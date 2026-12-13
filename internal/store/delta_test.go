// SPDX-FileCopyrightText: 2026 Viktor Ostashevskyi <ostash@ostash.kiev.ua>
// SPDX-License-Identifier: GPL-3.0-only

package store

import (
	"bytes"
	"context"
	"database/sql"
	"encoding/json"
	"fmt"
	"math/rand"
	"path/filepath"
	"strings"
	"testing"
	"time"
)

func openTestStore(t *testing.T) (*Store, string) {
	t.Helper()
	path := filepath.Join(t.TempDir(), "test.db")
	s, err := Open(path)
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { s.Close() })
	return s, path
}

// conversation is a growing chat: request i carries messages 0..2i and
// response i is message 2i+1, which request i+1 repeats.
type conversation struct {
	rng      *rand.Rand
	messages []map[string]string
	requests [][]byte
	replies  [][]byte
}

func (c *conversation) text() string {
	var b strings.Builder
	for i := 0; i < 60; i++ {
		fmt.Fprintf(&b, "%x ", c.rng.Uint32())
	}
	return b.String()
}

func newConversation(seed int64, turns int) *conversation {
	c := &conversation{rng: rand.New(rand.NewSource(seed))}
	// A long system prompt keeps the new messages a small share of every body.
	system := strings.Repeat(c.text(), 20)
	c.messages = append(c.messages, map[string]string{"role": "system", "content": system})
	for i := 0; i < turns; i++ {
		c.messages = append(c.messages, map[string]string{"role": "user", "content": c.text()})
		// Pretty-printed on purpose: the store minifies it.
		req, _ := json.MarshalIndent(map[string]any{"model": "m", "messages": c.messages}, "", "  ")
		reply := map[string]string{"role": "assistant", "content": c.text()}
		resp, _ := json.Marshal(map[string]any{"choices": []any{map[string]any{"message": reply}}})
		c.requests = append(c.requests, req)
		c.replies = append(c.replies, resp)
		c.messages = append(c.messages, reply)
	}
	return c
}

func (c *conversation) want(i int) string {
	return string(normalizedBody(c.requests[i]))
}

var testClock = time.Date(2026, 1, 1, 0, 0, 0, 0, time.UTC)

func saveOne(t *testing.T, s *Store, session string, req, resp []byte) int64 {
	t.Helper()
	testClock = testClock.Add(time.Second)
	id, err := s.SaveRequest(context.Background(), &RequestRecord{
		SessionKey:   session,
		StartedAt:    testClock,
		Method:       "POST",
		Endpoint:     "/x",
		Provider:     "p",
		StatusCode:   200,
		RequestBody:  req,
		ResponseBody: resp,
		Parser:       "openai_chat",
	})
	if err != nil {
		t.Fatal(err)
	}
	return id
}

func saveConversation(t *testing.T, s *Store, session string, c *conversation) []int64 {
	t.Helper()
	var ids []int64
	for i := range c.requests {
		ids = append(ids, saveOne(t, s, session, c.requests[i], c.replies[i]))
	}
	return ids
}

type rowShape struct {
	base  sql.NullInt64
	depth int
	delta bool
}

func shapeOf(t *testing.T, s *Store, id int64) rowShape {
	t.Helper()
	var sh rowShape
	var blob []byte
	if err := s.db.QueryRow(`SELECT request_body, request_body_base, request_body_depth FROM requests WHERE id = ?`, id).
		Scan(&blob, &sh.base, &sh.depth); err != nil {
		t.Fatal(err)
	}
	sh.delta = bytes.HasPrefix(blob, deltaMagic)
	return sh
}

func requireBodies(t *testing.T, s *Store, ids []int64, want func(i int) string) {
	t.Helper()
	ctx := context.Background()
	for i, id := range ids {
		d, err := s.GetRequest(ctx, id)
		if err != nil {
			t.Fatalf("get %d: %v", id, err)
		}
		if d.RequestBody != want(i) {
			t.Fatalf("request %d (index %d): body differs from original", id, i)
		}
	}
}

func TestDeltaRoundTripAcrossChainBoundary(t *testing.T) {
	s, _ := openTestStore(t)
	c := newConversation(1, 70)
	ids := saveConversation(t, s, "a", c)
	requireBodies(t, s, ids, c.want)

	fulls := 0
	for i, id := range ids {
		sh := shapeOf(t, s, id)
		if sh.depth >= maxDeltaChain {
			t.Fatalf("row %d depth %d", i, sh.depth)
		}
		if sh.depth == 0 {
			fulls++
			if sh.base.Valid || sh.delta {
				t.Fatalf("row %d: full copy with base or delta blob", i)
			}
			if i%maxDeltaChain != 0 {
				t.Fatalf("full copy at index %d, want one every %d", i, maxDeltaChain)
			}
			continue
		}
		if !sh.delta || sh.base.Int64 != ids[i-1] || sh.depth != i%maxDeltaChain {
			t.Fatalf("row %d: %+v", i, sh)
		}
	}
	if fulls != 3 {
		t.Fatalf("full copies: %d", fulls)
	}

	var sessionID int64
	s.db.QueryRow(`SELECT session_id FROM requests WHERE id = ?`, ids[0]).Scan(&sessionID)
	tree, err := s.ListRequestsForTree(context.Background(), sessionID)
	if err != nil {
		t.Fatal(err)
	}
	if len(tree) != len(ids) {
		t.Fatalf("tree rows: %d", len(tree))
	}
	for i, r := range tree {
		if string(r.RequestBody) != c.want(i) || string(r.ResponseBody) != string(c.replies[i]) {
			t.Fatalf("tree row %d differs", i)
		}
	}
}

func TestDeltaWindowCoversEarlyDictionaryBytes(t *testing.T) {
	rng := rand.New(rand.NewSource(7))
	dict := make([]byte, 3<<20)
	rng.Read(dict)
	// The body is mostly the very first dictionary bytes, which lie farthest
	// back from the body.
	body := append(append([]byte{}, dict[:1<<20]...), []byte("tail")...)
	blob, ok := encodeDelta(dict, body)
	if !ok {
		t.Fatal("encodeDelta refused")
	}
	if len(blob) > len(body)/20 {
		t.Fatalf("delta did not use the dictionary: %d of %d", len(blob), len(body))
	}
	got, err := decodeDelta(dict, blob)
	if err != nil || !bytes.Equal(got, body) {
		t.Fatalf("round trip failed: %v", err)
	}
	if _, ok := deltaWindow(1<<29, 1); ok {
		t.Fatal("window beyond the zstd maximum accepted")
	}
}

func TestDeltaCacheMissAfterReopen(t *testing.T) {
	s, path := openTestStore(t)
	c := newConversation(2, 12)
	ids := saveConversation(t, s, "a", &conversation{requests: c.requests[:6], replies: c.replies[:6]})
	s.Close()

	s2, err := Open(path)
	if err != nil {
		t.Fatal(err)
	}
	defer s2.Close()
	for i := 6; i < 12; i++ {
		ids = append(ids, saveOne(t, s2, "a", c.requests[i], c.replies[i]))
	}
	requireBodies(t, s2, ids, c.want)
	if sh := shapeOf(t, s2, ids[6]); !sh.delta || sh.base.Int64 != ids[5] || sh.depth != 6 {
		t.Fatalf("first save after reopen: %+v", sh)
	}
}

func TestDeltaMixedCodecs(t *testing.T) {
	s, _ := openTestStore(t)
	ctx := context.Background()
	c := newConversation(3, 8)

	res, err := s.db.ExecContext(ctx, `INSERT INTO sessions (session_key) VALUES ('legacy')`)
	if err != nil {
		t.Fatal(err)
	}
	sessionID, _ := res.LastInsertId()
	insert := func(req, resp []byte) int64 {
		testClock = testClock.Add(time.Second)
		res, err := s.db.ExecContext(ctx, `INSERT INTO requests
			(session_id, session_key, started_at, method, endpoint, status_code, parser, request_body, response_body)
			VALUES (?, 'legacy', ?, 'POST', '/x', 200, '', ?, ?)`,
			sessionID, formatTime(testClock), req, resp)
		if err != nil {
			t.Fatal(err)
		}
		id, _ := res.LastInsertId()
		return id
	}
	// Row 0 is verbatim and not minified (before compression existed), row 1 is
	// a plain zstd blob.
	ids := []int64{insert(c.requests[0], c.replies[0]), insert(compressBody(normalizedBody(c.requests[1])), c.replies[1])}
	wants := []string{string(c.requests[0]), c.want(1)}

	for i := 2; i < 8; i++ {
		ids = append(ids, saveOne(t, s, "legacy", c.requests[i], c.replies[i]))
		wants = append(wants, c.want(i))
	}
	// Row 2 is a delta against the zstd row; a later verbatim legacy-style row
	// appended afterwards becomes the base of the next save.
	if sh := shapeOf(t, s, ids[2]); !sh.delta || sh.base.Int64 != ids[1] {
		t.Fatalf("row 2: %+v", sh)
	}
	requireBodies(t, s, ids, func(i int) string { return wants[i] })

	// Verbatim row as the base of a delta.
	c2 := newConversation(4, 2)
	r0 := insert(c2.requests[0], c2.replies[0])
	r1 := saveOne(t, s, "legacy", c2.requests[1], c2.replies[1])
	if sh := shapeOf(t, s, r1); !sh.delta || sh.base.Int64 != r0 {
		t.Fatalf("delta against verbatim base: %+v", sh)
	}
	requireBodies(t, s, []int64{r0, r1}, func(i int) string {
		return []string{string(c2.requests[0]), c2.want(1)}[i]
	})
}

func TestDeltaFallsBackToFullCopyForUnrelatedBase(t *testing.T) {
	s, _ := openTestStore(t)
	a := newConversation(5, 3)
	b := newConversation(6, 3)
	first := saveOne(t, s, "a", a.requests[2], a.replies[2])
	second := saveOne(t, s, "a", b.requests[2], b.replies[2])
	if sh := shapeOf(t, s, second); sh.base.Valid || sh.depth != 0 || sh.delta {
		t.Fatalf("unrelated body stored as delta: %+v", sh)
	}
	requireBodies(t, s, []int64{first, second}, func(i int) string {
		return []string{a.want(2), b.want(2)}[i]
	})
}

func TestDeltaSessionlessRequestsAreFullCopies(t *testing.T) {
	s, _ := openTestStore(t)
	c := newConversation(8, 3)
	var ids []int64
	for i := range c.requests {
		ids = append(ids, saveOne(t, s, "", c.requests[i], c.replies[i]))
	}
	for _, id := range ids {
		if sh := shapeOf(t, s, id); sh.base.Valid || sh.depth != 0 || sh.delta {
			t.Fatalf("sessionless row %d: %+v", id, sh)
		}
	}
	requireBodies(t, s, ids, c.want)
}

func TestCompactBodiesLeavesDeltaBlobsAndBases(t *testing.T) {
	s, _ := openTestStore(t)
	ctx := context.Background()
	c := newConversation(9, 6)
	ids := saveConversation(t, s, "a", c)

	before := map[int64][]byte{}
	for _, id := range ids {
		var req, resp []byte
		s.db.QueryRow(`SELECT request_body, response_body FROM requests WHERE id = ?`, id).Scan(&req, &resp)
		before[id] = append(append([]byte{}, req...), resp...)
	}
	if _, err := s.CompactBodies(ctx); err != nil {
		t.Fatal(err)
	}
	for _, id := range ids {
		var req, resp []byte
		s.db.QueryRow(`SELECT request_body, response_body FROM requests WHERE id = ?`, id).Scan(&req, &resp)
		if !bytes.Equal(append(append([]byte{}, req...), resp...), before[id]) {
			t.Fatalf("CompactBodies changed row %d", id)
		}
	}
	requireBodies(t, s, ids, c.want)

	// A verbatim legacy row that is a base must not be minified.
	res, _ := s.db.ExecContext(ctx, `INSERT INTO sessions (session_key) VALUES ('legacy')`)
	sid, _ := res.LastInsertId()
	l := newConversation(10, 2)
	res, err := s.db.ExecContext(ctx, `INSERT INTO requests
		(session_id, session_key, started_at, method, endpoint, status_code, parser, request_body, response_body)
		VALUES (?, 'legacy', ?, 'POST', '/x', 200, '', ?, ?)`,
		sid, formatTime(testClock), l.requests[0], l.replies[0])
	if err != nil {
		t.Fatal(err)
	}
	baseID, _ := res.LastInsertId()
	depID := saveOne(t, s, "legacy", l.requests[1], l.replies[1])
	if sh := shapeOf(t, s, depID); !sh.delta {
		t.Fatalf("dependent not a delta: %+v", sh)
	}
	if _, err := s.CompactBodies(ctx); err != nil {
		t.Fatal(err)
	}
	requireBodies(t, s, []int64{baseID, depID}, func(i int) string {
		return []string{string(l.requests[0]), l.want(1)}[i]
	})
}
