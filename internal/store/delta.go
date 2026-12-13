// SPDX-FileCopyrightText: 2026 Viktor Ostashevskyi <ostash@ostash.kiev.ua>
// SPDX-License-Identifier: GPL-3.0-only

package store

import (
	"bytes"
	"context"
	"database/sql"
	"fmt"
	"sync"

	"github.com/klauspost/compress/zstd"
)

// A request body repeats the whole conversation so far, which is the previous
// request body plus the previous response. Compressing a body with that text as
// a raw zstd dictionary shrinks it to roughly the newly added messages while
// staying lossless and byte-exact. Only request_body is stored this way; the
// stored form is a zstd frame behind deltaMagic (codec 0x02) and the row points
// at the row that supplies the dictionary through request_body_base.
//
// The dictionary of a row is its decoded request body followed directly by its
// decoded response body. "Decoded" means exactly what the stored blobs decode
// to, so it is built from the stored form (JSON already minified), never from
// the bytes before encodeBody.
const storageCodecDelta = 0x02

var deltaMagic = []byte{0x00, 'D', 'L', 'P', storageCodecDelta}

const (
	// maxDeltaChain bounds how many rows a read has to decode: a chain of
	// delta rows is cut by a full copy at least every maxDeltaChain rows.
	maxDeltaChain = 32

	// maxDeltaRatio is the largest share of the body a delta blob may take
	// before it is considered not worth the dependency on its base. An
	// unrelated base (a different conversation) lands here.
	maxDeltaRatio = 10 // percent

	// minDeltaWindow is the smallest zstd window used for delta frames.
	minDeltaWindow = 1 << 20

	// deltaDictID is arbitrary: the dictionary is raw, supplied by the caller
	// on both sides, and never looked up by ID.
	deltaDictID = 1

	// deltaCacheSessions is how many sessions keep their last dictionary in
	// memory. Capture is usually one or a few concurrent sessions.
	deltaCacheSessions = 8
)

// deltaBase is the row a new request body is delta-encoded against.
type deltaBase struct {
	id    int64
	depth int
	dict  []byte
}

// deltaWindow returns the zstd window needed to cover the dictionary and the
// body, or false when it would exceed what zstd supports.
func deltaWindow(dictLen, bodyLen int) (int, bool) {
	need := dictLen + bodyLen
	w := minDeltaWindow
	for w < need {
		w <<= 1
		if w > zstd.MaxWindowSize {
			return 0, false
		}
	}
	return w, w <= zstd.MaxWindowSize
}

// encodeDelta compresses body with dict as a raw dictionary. It reports false
// when the window cannot cover both.
func encodeDelta(dict, body []byte) ([]byte, bool) {
	window, ok := deltaWindow(len(dict), len(body))
	if !ok {
		return nil, false
	}
	enc, err := zstd.NewWriter(nil,
		zstd.WithEncoderDictRaw(deltaDictID, dict),
		zstd.WithWindowSize(window),
		zstd.WithEncoderConcurrency(1),
		// The default level indexes only a small part of a dictionary of
		// megabytes and misses most of it; this one finds the matches.
		zstd.WithEncoderLevel(zstd.SpeedBetterCompression))
	if err != nil {
		return nil, false
	}
	defer enc.Close()
	out := make([]byte, len(deltaMagic), len(deltaMagic)+len(body)/8)
	copy(out, deltaMagic)
	return enc.EncodeAll(body, out), true
}

// decodeDelta reverses encodeDelta. Unlike decodeBody it never falls back to
// returning the stored bytes: without the right dictionary they are garbage.
func decodeDelta(dict, blob []byte) ([]byte, error) {
	// The frame header carries the window the encoder chose for dictionary plus
	// body. Allow the largest window zstd supports and let the header decide.
	dec, err := zstd.NewReader(nil,
		zstd.WithDecoderDictRaw(deltaDictID, dict),
		zstd.WithDecoderMaxWindow(zstd.MaxWindowSize),
		zstd.WithDecoderConcurrency(1))
	if err != nil {
		return nil, err
	}
	defer dec.Close()
	out, err := dec.DecodeAll(blob[len(deltaMagic):], nil)
	if err != nil {
		return nil, fmt.Errorf("decode delta request body: %w", err)
	}
	return out, nil
}

// normalizedBody is what decodeBody(encodeBody(body)) returns: JSON minified,
// everything else unchanged.
func normalizedBody(body []byte) []byte {
	if len(body) == 0 {
		return body
	}
	if compacted, ok := compactJSON(body); ok {
		return compacted
	}
	return body
}

// makeDictionary builds the dictionary a dependent row uses from the decoded
// bodies of its base.
func makeDictionary(request, response []byte) []byte {
	dict := make([]byte, 0, len(request)+len(response))
	dict = append(dict, request...)
	return append(dict, response...)
}

// encodedRequest is a request body ready to store.
type encodedRequest struct {
	blob  []byte
	base  sql.NullInt64
	depth int
}

// encodeRequestBody chooses between a delta against prev and a full copy. body
// must already be in stored form (see normalizedBody). A full copy is used when
// there is no base, the chain is long enough, the window cannot cover the
// dictionary, or the delta is not clearly smaller than the body.
func encodeRequestBody(body []byte, prev *deltaBase) encodedRequest {
	plain := encodedRequest{blob: encodeBody(body)}
	if prev == nil || prev.depth+1 >= maxDeltaChain || len(body) < minCompressSize || len(prev.dict) == 0 {
		return plain
	}
	delta, ok := encodeDelta(prev.dict, body)
	if !ok || len(delta)*100 > len(body)*maxDeltaRatio || len(delta) >= len(plain.blob) {
		return plain
	}
	return encodedRequest{
		blob:  delta,
		base:  sql.NullInt64{Int64: prev.id, Valid: true},
		depth: prev.depth + 1,
	}
}

// decodeRequestBody decodes a stored request_body given the dictionary of its
// base (nil for full copies).
func decodeRequestBody(blob, dict []byte) ([]byte, error) {
	if bytes.HasPrefix(blob, deltaMagic) {
		return decodeDelta(dict, blob)
	}
	return decodeBody(blob)
}

type querier interface {
	QueryContext(ctx context.Context, query string, args ...any) (*sql.Rows, error)
}

// loadDictionary returns the dictionary of row id (its decoded request body
// followed by its decoded response body) by decoding the chain that leads to
// it, root first. One recursive query fetches the whole chain.
func loadDictionary(ctx context.Context, q querier, id int64) ([]byte, error) {
	rows, err := q.QueryContext(ctx, `
		WITH RECURSIVE chain(id, base, request_body, response_body, n) AS (
			SELECT id, request_body_base, request_body, response_body, 0
			FROM requests WHERE id = ?
			UNION ALL
			SELECT r.id, r.request_body_base, r.request_body, r.response_body, c.n + 1
			FROM requests r JOIN chain c ON r.id = c.base
		)
		SELECT id, request_body, response_body FROM chain ORDER BY n DESC`, id)
	if err != nil {
		return nil, err
	}
	defer rows.Close()

	var dict []byte
	first := true
	for rows.Next() {
		var rowID int64
		var reqBlob, respBlob []byte
		if err := rows.Scan(&rowID, &reqBlob, &respBlob); err != nil {
			return nil, err
		}
		first = false
		request, err := decodeRequestBody(reqBlob, dict)
		if err != nil {
			return nil, fmt.Errorf("request %d: %w", rowID, err)
		}
		response, err := decodeBody(respBlob)
		if err != nil {
			return nil, fmt.Errorf("request %d response: %w", rowID, err)
		}
		dict = makeDictionary(request, response)
	}
	if err := rows.Err(); err != nil {
		return nil, err
	}
	if first {
		return nil, sql.ErrNoRows
	}
	return dict, nil
}

// deltaCache remembers the last saved request of a few sessions so that saving
// does not decode the base chain again. It only mirrors committed rows.
type deltaCache struct {
	mu      sync.Mutex
	entries map[int64]deltaBase
	order   []int64 // oldest first
}

func (c *deltaCache) get(sessionID int64) (deltaBase, bool) {
	c.mu.Lock()
	defer c.mu.Unlock()
	b, ok := c.entries[sessionID]
	return b, ok
}

func (c *deltaCache) put(sessionID int64, b deltaBase) {
	c.mu.Lock()
	defer c.mu.Unlock()
	if c.entries == nil {
		c.entries = make(map[int64]deltaBase)
	}
	if _, ok := c.entries[sessionID]; !ok {
		if len(c.order) >= deltaCacheSessions {
			delete(c.entries, c.order[0])
			c.order = c.order[1:]
		}
		c.order = append(c.order, sessionID)
	}
	c.entries[sessionID] = b
}

func (c *deltaCache) invalidate(sessionIDs ...int64) {
	c.mu.Lock()
	defer c.mu.Unlock()
	for _, id := range sessionIDs {
		if _, ok := c.entries[id]; !ok {
			continue
		}
		delete(c.entries, id)
		for i, v := range c.order {
			if v == id {
				c.order = append(c.order[:i], c.order[i+1:]...)
				break
			}
		}
	}
}

func (c *deltaCache) clear() {
	c.mu.Lock()
	defer c.mu.Unlock()
	c.entries = nil
	c.order = nil
}

// sessionBase returns the delta base for a new request of the session: its
// last saved request. The cache is checked against the table because it is
// only a hint; the caller holds the write lock, so the answer stays valid.
func (s *Store) sessionBase(ctx context.Context, tx *sql.Tx, sessionID int64) (*deltaBase, error) {
	var lastID int64
	var depth int
	err := tx.QueryRowContext(ctx,
		`SELECT id, request_body_depth FROM requests WHERE session_id = ? ORDER BY id DESC LIMIT 1`,
		sessionID).Scan(&lastID, &depth)
	if err == sql.ErrNoRows {
		return nil, nil
	}
	if err != nil {
		return nil, err
	}
	if b, ok := s.deltas.get(sessionID); ok && b.id == lastID {
		return &b, nil
	}
	dict, err := loadDictionary(ctx, tx, lastID)
	if err != nil {
		return nil, err
	}
	return &deltaBase{id: lastID, depth: depth, dict: dict}, nil
}
