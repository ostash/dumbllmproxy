// SPDX-FileCopyrightText: 2026 Viktor Ostashevskyi <ostash@ostash.kiev.ua>
// SPDX-License-Identifier: GPL-3.0-only

package store

import (
	"context"
	"testing"
)

// deleteAndCheck deletes the rows at the given indexes and requires every
// survivor to decode to its original body, both singly and as a session tree.
func deleteAndCheck(t *testing.T, turns int, doomed []int, bulk bool) (*Store, []int64) {
	t.Helper()
	s, _ := openTestStore(t)
	ctx := context.Background()
	c := newConversation(int64(turns), turns)
	ids := saveConversation(t, s, "a", c)
	var sessionID int64
	s.db.QueryRow(`SELECT session_id FROM requests WHERE id = ?`, ids[0]).Scan(&sessionID)

	gone := map[int]bool{}
	var doomedIDs []int64
	for _, i := range doomed {
		if !gone[i] {
			doomedIDs = append(doomedIDs, ids[i])
		}
		gone[i] = true
	}
	if bulk {
		// Duplicates in the input are ignored.
		n, err := s.DeleteRequests(ctx, append(doomedIDs, doomedIDs[0]))
		if err != nil || int(n) != len(doomedIDs) {
			t.Fatalf("bulk delete: n=%d err=%v", n, err)
		}
	} else {
		for _, id := range doomedIDs {
			if ok, err := s.DeleteRequest(ctx, id); err != nil || !ok {
				t.Fatalf("delete %d: ok=%v err=%v", id, ok, err)
			}
		}
	}

	var surviving []int64
	var idx []int
	for i, id := range ids {
		if !gone[i] {
			surviving = append(surviving, id)
			idx = append(idx, i)
		}
	}
	requireBodies(t, s, surviving, func(k int) string { return c.want(idx[k]) })

	if len(surviving) > 0 {
		tree, err := s.ListRequestsForTree(ctx, sessionID)
		if err != nil {
			t.Fatal(err)
		}
		if len(tree) != len(surviving) {
			t.Fatalf("tree has %d rows, want %d", len(tree), len(surviving))
		}
		for k, r := range tree {
			if r.ID != surviving[k] || string(r.RequestBody) != c.want(idx[k]) {
				t.Fatalf("tree row %d differs", k)
			}
		}
	}
	// New saves must keep working after the delete (stale cache would fail).
	extra := newConversation(99, 1)
	id := saveOne(t, s, "a", extra.requests[0], extra.replies[0])
	requireBodies(t, s, []int64{id}, func(int) string { return extra.want(0) })
	return s, ids
}

func TestDeleteFullCopy(t *testing.T) {
	s, ids := deleteAndCheck(t, 6, []int{0}, false)
	if sh := shapeOf(t, s, ids[1]); sh.base.Valid || sh.depth != 0 || sh.delta {
		t.Fatalf("dependent of a deleted full copy: %+v", sh)
	}
	// Further rows keep their delta against the rewritten one.
	if sh := shapeOf(t, s, ids[2]); !sh.delta || sh.base.Int64 != ids[1] {
		t.Fatalf("grand-dependent: %+v", sh)
	}
}

func TestDeleteMiddleLink(t *testing.T) {
	s, ids := deleteAndCheck(t, 6, []int{3}, false)
	if sh := shapeOf(t, s, ids[4]); sh.base.Valid || sh.depth != 0 {
		t.Fatalf("dependent of a deleted link: %+v", sh)
	}
	if sh := shapeOf(t, s, ids[2]); !sh.delta {
		t.Fatalf("predecessor changed: %+v", sh)
	}
}

func TestDeleteLastLink(t *testing.T) {
	deleteAndCheck(t, 6, []int{5}, false)
}

func TestDeleteBulkRangeSpanningChains(t *testing.T) {
	var doomed []int
	for i := 20; i < 50; i++ {
		doomed = append(doomed, i)
	}
	deleteAndCheck(t, 70, doomed, true)
	// Scattered, in reverse order, with a duplicate.
	deleteAndCheck(t, 40, []int{35, 1, 33, 2, 32, 33, 0}, true)
}

func TestDeleteWholeSession(t *testing.T) {
	s, _ := openTestStore(t)
	ctx := context.Background()
	c := newConversation(11, 10)
	ids := saveConversation(t, s, "a", c)
	if n, err := s.DeleteRequests(ctx, ids); err != nil || n != int64(len(ids)) {
		t.Fatalf("delete session: n=%d err=%v", n, err)
	}
	var n int
	s.db.QueryRow(`SELECT COUNT(*) FROM sessions`).Scan(&n)
	if n != 0 {
		t.Fatalf("session row left behind")
	}
	// The cache must not point at the deleted rows.
	d := newConversation(12, 2)
	got := []int64{saveOne(t, s, "a", d.requests[0], d.replies[0]), saveOne(t, s, "a", d.requests[1], d.replies[1])}
	requireBodies(t, s, got, d.want)
}

func TestDirectDeleteOfBaseIsRefused(t *testing.T) {
	s, _ := openTestStore(t)
	c := newConversation(13, 3)
	ids := saveConversation(t, s, "a", c)
	if _, err := s.db.Exec(`DELETE FROM requests WHERE id = ?`, ids[0]); err == nil {
		t.Fatal("deleting a base with dependents succeeded")
	}
	requireBodies(t, s, ids, c.want)
}

func TestInitSchemaAddsDeltaColumnsToOldDatabase(t *testing.T) {
	s, path := openTestStore(t)
	for _, stmt := range []string{
		`DROP INDEX idx_requests_body_base`,
		`ALTER TABLE requests DROP COLUMN request_body_base`,
		`ALTER TABLE requests DROP COLUMN request_body_depth`,
	} {
		if _, err := s.db.Exec(stmt); err != nil {
			t.Fatal(err)
		}
	}
	s.Close()
	for i := 0; i < 2; i++ { // the second open must be a no-op
		s2, err := Open(path)
		if err != nil {
			t.Fatal(err)
		}
		c := newConversation(14, 3)
		ids := saveConversation(t, s2, "a", c)
		requireBodies(t, s2, ids, c.want)
		s2.Close()
	}
}
