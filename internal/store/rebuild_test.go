// SPDX-FileCopyrightText: 2026 Viktor Ostashevskyi <ostash@ostash.kiev.ua>
// SPDX-License-Identifier: GPL-3.0-only

package store

import (
	"context"
	"database/sql"
	"testing"
	"time"
)

// insertLegacy writes a row the way versions before delta encoding did: a
// full copy through encodeBody and no base.
func insertLegacy(t *testing.T, s *Store, sessionID sql.NullInt64, req, resp []byte) int64 {
	t.Helper()
	testClock = testClock.Add(time.Second)
	res, err := s.db.Exec(`INSERT INTO requests
		(session_id, started_at, method, endpoint, status_code, parser, request_body, response_body)
		VALUES (?, ?, 'POST', '/x', 200, '', ?, ?)`,
		sessionID, formatTime(testClock), encodeBody(req), encodeBody(resp))
	if err != nil {
		t.Fatal(err)
	}
	id, _ := res.LastInsertId()
	return id
}

func TestRebuildRequestDeltas(t *testing.T) {
	s, _ := openTestStore(t)
	ctx := context.Background()

	res, err := s.db.Exec(`INSERT INTO sessions (session_key) VALUES ('old')`)
	if err != nil {
		t.Fatal(err)
	}
	sid, _ := res.LastInsertId()
	c := newConversation(20, 40)
	var ids []int64
	for i := range c.requests {
		ids = append(ids, insertLegacy(t, s, sql.NullInt64{Int64: sid, Valid: true}, c.requests[i], c.replies[i]))
	}
	// A verbatim, non-minified legacy row cannot be re-encoded without
	// changing its bytes and is left alone.
	raw := c.requests[0]
	res, err = s.db.Exec(`INSERT INTO requests
		(session_id, started_at, method, endpoint, status_code, parser, request_body, response_body)
		VALUES (?, ?, 'POST', '/x', 200, '', ?, ?)`, sid, formatTime(testClock.Add(time.Hour)), raw, c.replies[0])
	if err != nil {
		t.Fatal(err)
	}
	rawID, _ := res.LastInsertId()
	// A sessionless row is untouched.
	loose := insertLegacy(t, s, sql.NullInt64{}, c.requests[3], c.replies[3])

	var treeBefore []RequestForTree
	if treeBefore, err = s.ListRequestsForTree(ctx, sid); err != nil {
		t.Fatal(err)
	}
	var looseBefore []byte
	s.db.QueryRow(`SELECT request_body FROM requests WHERE id = ?`, loose).Scan(&looseBefore)

	st, err := s.RebuildRequestDeltas(ctx)
	if err != nil {
		t.Fatal(err)
	}
	if st.Rows != 41 || st.Skipped != 1 || st.Sessions != 1 || st.Deltas == 0 || st.BytesAfter*5 > st.BytesBefore {
		t.Fatalf("unexpected stats: %+v", st)
	}
	requireBodies(t, s, ids, c.want)
	requireBodies(t, s, []int64{rawID}, func(int) string { return string(raw) })

	treeAfter, err := s.ListRequestsForTree(ctx, sid)
	if err != nil {
		t.Fatal(err)
	}
	if len(treeAfter) != len(treeBefore) {
		t.Fatalf("tree size changed: %d -> %d", len(treeBefore), len(treeAfter))
	}
	for i := range treeBefore {
		a, b := treeBefore[i], treeAfter[i]
		if a.ID != b.ID || string(a.RequestBody) != string(b.RequestBody) || string(a.ResponseBody) != string(b.ResponseBody) {
			t.Fatalf("tree row %d differs after rebuild", i)
		}
	}
	var looseAfter []byte
	s.db.QueryRow(`SELECT request_body FROM requests WHERE id = ?`, loose).Scan(&looseAfter)
	if string(looseAfter) != string(looseBefore) {
		t.Fatal("sessionless row was rewritten")
	}
	for i, id := range ids {
		if sh := shapeOf(t, s, id); sh.depth >= maxDeltaChain || (i > 0 && i%maxDeltaChain == 0 && sh.depth != 0) {
			t.Fatalf("row %d: %+v", i, sh)
		}
	}

	again, err := s.RebuildRequestDeltas(ctx)
	if err != nil {
		t.Fatal(err)
	}
	if again.Changed != 0 || again.BytesAfter != st.BytesAfter {
		t.Fatalf("rebuild is not idempotent: %+v then %+v", st, again)
	}

	// New saves continue the rebuilt chain.
	next := newConversation(20, 41)
	id := saveOne(t, s, "old", next.requests[40], next.replies[40])
	requireBodies(t, s, []int64{id}, func(int) string { return next.want(40) })
}
