// SPDX-FileCopyrightText: 2026 Viktor Ostashevskyi <ostash@ostash.kiev.ua>
// SPDX-License-Identifier: GPL-3.0-only

package store

import (
	"bytes"
	"context"
	"database/sql"
	"fmt"
)

// RebuildStats summarizes RebuildRequestDeltas. Byte counts are the stored
// size of request_body over the processed rows.
type RebuildStats struct {
	Sessions    int
	Rows        int
	Changed     int // rows whose stored blob, base or depth changed
	Deltas      int // rows stored as deltas afterwards
	FullCopies  int // rows stored as full copies afterwards
	Skipped     int // rows kept as they are because re-encoding would change their bytes
	BytesBefore int64
	BytesAfter  int64
}

// RebuildRequestDeltas re-encodes the request bodies of every session with the
// current write logic, in id order, so databases written before delta encoding
// shrink and the result matches what SaveRequest would have produced. Request
// bodies are verified to decode to the same bytes before the single
// transaction commits; any mismatch aborts it. Rows without a session are left
// alone. Running it again changes nothing.
func (s *Store) RebuildRequestDeltas(ctx context.Context) (RebuildStats, error) {
	var st RebuildStats
	tx, err := s.db.BeginTx(ctx, nil)
	if err != nil {
		return st, err
	}
	defer tx.Rollback()

	sessions, err := queryInt64s(ctx, tx,
		`SELECT DISTINCT session_id FROM requests WHERE session_id IS NOT NULL ORDER BY session_id`)
	if err != nil {
		return st, err
	}
	for _, sessionID := range sessions {
		if err := rebuildSession(ctx, tx, sessionID, &st); err != nil {
			return st, fmt.Errorf("session %d: %w", sessionID, err)
		}
		st.Sessions++
	}
	if err := tx.Commit(); err != nil {
		return st, err
	}
	s.deltas.clear()
	return st, nil
}

func queryInt64s(ctx context.Context, q querier, query string, args ...any) ([]int64, error) {
	rows, err := q.QueryContext(ctx, query, args...)
	if err != nil {
		return nil, err
	}
	defer rows.Close()
	var out []int64
	for rows.Next() {
		var v int64
		if err := rows.Scan(&v); err != nil {
			return nil, err
		}
		out = append(out, v)
	}
	return out, rows.Err()
}

type storedRequest struct {
	id       int64
	request  []byte
	response []byte
	base     sql.NullInt64
	depth    int
}

func rebuildSession(ctx context.Context, tx *sql.Tx, sessionID int64, st *RebuildStats) error {
	// Load the stored blobs of the session first: the transaction cannot update
	// rows while a result set is open.
	rows, err := tx.QueryContext(ctx, `
		SELECT id, request_body, response_body, request_body_base, request_body_depth
		FROM requests WHERE session_id = ? ORDER BY id`, sessionID)
	if err != nil {
		return err
	}
	var all []storedRequest
	for rows.Next() {
		var r storedRequest
		if err := rows.Scan(&r.id, &r.request, &r.response, &r.base, &r.depth); err != nil {
			rows.Close()
			return err
		}
		all = append(all, r)
	}
	err = rows.Err()
	rows.Close()
	if err != nil {
		return err
	}

	var prev *deltaBase
	// prevID/prevDecoded let the common case, an old delta against the previous
	// row, skip the chain query. Updates made earlier in this transaction keep
	// decoded bytes unchanged, so the chain query is always valid.
	var prevDecoded []byte
	for _, r := range all {
		var dict []byte
		switch {
		case !r.base.Valid:
		case prev != nil && prev.id == r.base.Int64:
			dict = prev.dict
		default:
			if dict, err = loadDictionary(ctx, tx, r.base.Int64); err != nil {
				return fmt.Errorf("request %d: %w", r.id, err)
			}
		}
		decoded, err := decodeRequestBody(r.request, dict)
		if err != nil {
			return fmt.Errorf("request %d: %w", r.id, err)
		}
		prevDecoded = decoded

		st.Rows++
		st.BytesBefore += int64(len(r.request))

		next := r
		if bytes.Equal(normalizedBody(decoded), decoded) {
			enc := encodeRequestBody(decoded, prev)
			// Verify against the dictionary the new blob refers to.
			var check []byte
			if enc.base.Valid {
				check, err = decodeRequestBody(enc.blob, prev.dict)
			} else {
				check, err = decodeRequestBody(enc.blob, nil)
			}
			if err != nil {
				return fmt.Errorf("request %d: verify: %w", r.id, err)
			}
			if !bytes.Equal(check, decoded) {
				return fmt.Errorf("request %d: re-encoded body does not match the original", r.id)
			}
			next = storedRequest{id: r.id, request: enc.blob, response: r.response, base: enc.base, depth: enc.depth}
		} else {
			// A legacy verbatim body that is not minified cannot be stored as
			// a full copy without changing its bytes, so leave it in place.
			st.Skipped++
		}

		if next.base != r.base || next.depth != r.depth || !bytes.Equal(next.request, r.request) {
			if _, err := tx.ExecContext(ctx,
				`UPDATE requests SET request_body = ?, request_body_base = ?, request_body_depth = ? WHERE id = ?`,
				next.request, next.base, next.depth, r.id); err != nil {
				return err
			}
			st.Changed++
		}
		st.BytesAfter += int64(len(next.request))
		if next.base.Valid {
			st.Deltas++
		} else {
			st.FullCopies++
		}
		response, err := decodeBody(r.response)
		if err != nil {
			return fmt.Errorf("request %d response: %w", r.id, err)
		}
		prev = &deltaBase{id: r.id, depth: next.depth, dict: makeDictionary(prevDecoded, response)}
	}
	return nil
}
