// Package storagetest needs TS_TEST_DATABASE_URL, a postgres:// URL whose role may CREATE
// DATABASE; without it the calling test is skipped.
package storagetest

import (
	"context"
	"crypto/rand"
	"net/url"
	"os"
	"strings"
	"testing"

	"github.com/jackc/pgx/v5"
	"github.com/jackc/pgx/v5/pgxpool"

	"github.com/asia-hokak/token-splitwise/server/internal/storage"
)

// pgxpool's default is max(4, NumCPU), so a test needing more connections would pass or fail by machine.
const testPoolMaxConns = "10"

// NewDB returns a migrated database that is dropped when the test ends.
func NewDB(t testing.TB) *pgxpool.Pool {
	t.Helper()
	pool := NewEmptyDB(t)
	if err := storage.Migrate(context.Background(), pool); err != nil {
		t.Fatalf("migrate test database: %v", err)
	}
	return pool
}

// NewEmptyDB is NewDB without migrations.
func NewEmptyDB(t testing.TB) *pgxpool.Pool {
	t.Helper()
	base := os.Getenv("TS_TEST_DATABASE_URL")
	if base == "" {
		t.Skip("TS_TEST_DATABASE_URL is not set; skipping PostgreSQL integration test")
	}
	u, err := url.Parse(base)
	if err != nil {
		t.Fatal("TS_TEST_DATABASE_URL must be a postgres:// URL") // err would echo the password
	}
	// Not t.Context(): it is cancelled before cleanups run, and the drop must still happen.
	ctx := context.Background()

	admin, err := storage.Open(ctx, base)
	if err != nil {
		t.Fatalf("open admin pool: %v", err)
	}
	dbName := "ts_test_" + strings.ToLower(rand.Text())
	quoted := pgx.Identifier{dbName}.Sanitize()
	if _, err := admin.Exec(ctx, "CREATE DATABASE "+quoted); err != nil {
		admin.Close()
		t.Fatalf("create test database: %v", err)
	}

	u.Path = "/" + dbName
	q := u.Query()
	q.Set("pool_max_conns", testPoolMaxConns)
	u.RawQuery = q.Encode()
	pool, err := storage.Open(ctx, u.String())
	t.Cleanup(func() {
		if pool != nil {
			pool.Close()
		}
		if _, err := admin.Exec(ctx, "DROP DATABASE "+quoted+" WITH (FORCE)"); err != nil {
			t.Errorf("drop test database: %v", err)
		}
		admin.Close()
	})
	if err != nil {
		t.Fatalf("open test pool: %v", err)
	}
	return pool
}
