package management

import (
	"context"
	"crypto/rand"
	"testing"
	"time"

	"github.com/asia-hokak/token-splitwise/server/internal/storage/storagetest"
)

func TestPurgeDeletesOnlyExpiredRows(t *testing.T) {
	pool := storagetest.NewDB(t)
	ctx := context.Background()
	user := newUserID(t, pool, "purge_user")
	exec := func(q string, args ...any) {
		t.Helper()
		if _, err := pool.Exec(ctx, q, args...); err != nil {
			t.Fatal(err)
		}
	}
	for _, s := range []struct{ name, age string }{
		{"expired-1", "-2 hours"}, {"expired-2", "-1 minute"}, {"expired-3", "-30 days"}, {"live", "+1 hour"},
	} {
		hash := make([]byte, 32)
		rand.Read(hash)
		exec(`INSERT INTO sessions (user_id, token_hash, created_at, expires_at)
			VALUES ($1, $2, now() - interval '60 days', now() + $3::interval)`, user, hash, s.age)
	}
	for _, k := range []struct{ key, age string }{
		{"old-key-1", "25 hours"}, {"old-key-2", "48 hours"}, {"old-key-3", "24 hours 1 minute"}, {"recent-key", "23 hours"},
	} {
		exec(`INSERT INTO idempotency_keys (user_id, key, request_hash, created_at)
			VALUES ($1, $2, $3, now() - $4::interval)`, user, k.key, make([]byte, 32), k.age)
	}

	// A batch of 1 must still loop until every expired row is gone.
	if err := purge(ctx, pool, 1); err != nil {
		t.Fatal(err)
	}

	var sessions, keys int
	var live bool
	var key string
	if err := pool.QueryRow(ctx, `SELECT count(*), bool_and(expires_at > now()) FROM sessions`).Scan(&sessions, &live); err != nil {
		t.Fatal(err)
	}
	if err := pool.QueryRow(ctx, `SELECT count(*), min(key) FROM idempotency_keys`).Scan(&keys, &key); err != nil {
		t.Fatal(err)
	}
	if sessions != 1 || !live || keys != 1 || key != "recent-key" {
		t.Fatalf("left %d sessions (live %v), %d keys (%q)", sessions, live, keys, key)
	}
}

func TestRunPurgeStopsWithContext(t *testing.T) {
	pool := storagetest.NewDB(t)
	ctx, cancel := context.WithCancel(context.Background())
	done := make(chan struct{})
	go func() {
		runPurge(ctx, pool, time.Millisecond)
		close(done)
	}()
	time.Sleep(20 * time.Millisecond)
	cancel()
	select {
	case <-done:
	case <-time.After(5 * time.Second):
		t.Fatal("runPurge did not stop")
	}
}
