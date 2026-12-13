// SPDX-FileCopyrightText: 2026 Viktor Ostashevskyi <ostash@ostash.kiev.ua>
// SPDX-License-Identifier: GPL-3.0-only

package store

import (
	"bytes"
	"context"
	"encoding/json"
	"path/filepath"
	"strings"
	"testing"
	"time"
)

func TestCompactBodies(t *testing.T) {
	path := filepath.Join(t.TempDir(), "test.db")
	s, err := Open(path)
	if err != nil {
		t.Fatal(err)
	}
	defer s.Close()

	ctx := context.Background()
	now := formatTime(time.Now().UTC())

	pretty := []byte("{\n  \"model\": \"m\",\n  \"messages\": [{\"role\": \"user\", \"content\": \"" +
		strings.Repeat("x", 2000) + "\"}]\n}")
	prefixed := append(append([]byte{}, storagePrefix...), []byte("payload")...)
	insert := func(body []byte) int64 {
		res, err := s.db.ExecContext(ctx, `INSERT INTO requests
			(started_at, method, endpoint, status_code, parser, request_body, response_body)
			VALUES (?, 'POST', '/x', 200, '', ?, ?)`,
			now, body, body)
		if err != nil {
			t.Fatal(err)
		}
		id, _ := res.LastInsertId()
		return id
	}
	largeID := insert(pretty)
	prefixedID := insert(prefixed)

	changed, err := s.CompactBodies(ctx)
	if err != nil {
		t.Fatal(err)
	}
	// The prefixed row reads as a marker with an unknown codec ('p'), so it
	// is left alone rather than escaped. Bodies captured since compression
	// existed are escaped on write, and older rows are JSON or text, which
	// never start with the NUL byte of the prefix.
	if changed != 1 {
		t.Fatalf("expected 1 row changed, got %d", changed)
	}

	var stored []byte
	if err := s.db.QueryRowContext(ctx, `SELECT request_body FROM requests WHERE id = ?`, largeID).Scan(&stored); err != nil {
		t.Fatal(err)
	}
	if !bytes.HasPrefix(stored, storageMagic) {
		t.Fatalf("large body was not compressed: %x", stored[:len(storageMagic)])
	}
	detail, err := s.GetRequest(ctx, largeID)
	if err != nil {
		t.Fatal(err)
	}
	var minified bytes.Buffer
	if err := json.Compact(&minified, pretty); err != nil {
		t.Fatal(err)
	}
	if detail.RequestBody != minified.String() {
		t.Fatalf("large body not restored")
	}

	if _, err := s.GetRequest(ctx, prefixedID); err == nil || !strings.Contains(err.Error(), "unsupported storage codec") {
		t.Fatalf("unknown codec should fail to read, got %v", err)
	}

	changed, err = s.CompactBodies(ctx)
	if err != nil {
		t.Fatal(err)
	}
	if changed != 0 {
		t.Fatalf("second run should be a no-op, changed %d", changed)
	}
}
