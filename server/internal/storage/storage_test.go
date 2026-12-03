package storage

import (
	"context"
	"crypto/rand"
	"encoding/hex"
	"errors"
	"net/url"
	"os"
	"slices"
	"sync"
	"testing"
	"testing/fstest"

	"github.com/jackc/pgx/v5"
	"github.com/jackc/pgx/v5/pgxpool"

	"github.com/asia-hokak/token-splitwise/server/migrations"
)

// newTestDB creates an empty, uniquely named database on the server named by
// TS_TEST_DATABASE_URL (URL form, role needs CREATEDB) and drops it when the test ends.
func newTestDB(t *testing.T) *pgxpool.Pool {
	t.Helper()
	base := os.Getenv("TS_TEST_DATABASE_URL")
	if base == "" {
		t.Skip("TS_TEST_DATABASE_URL is not set; skipping PostgreSQL integration test")
	}
	ctx := context.Background()

	admin, err := Open(ctx, base)
	if err != nil {
		t.Fatalf("open admin pool: %v", err)
	}
	suffix := make([]byte, 8)
	if _, err := rand.Read(suffix); err != nil {
		t.Fatal(err)
	}
	dbName := "ts_test_" + hex.EncodeToString(suffix)
	name := pgx.Identifier{dbName}.Sanitize()
	if _, err := admin.Exec(ctx, "CREATE DATABASE "+name); err != nil {
		admin.Close()
		t.Fatalf("create test database: %v", err)
	}

	u, err := url.Parse(base)
	if err != nil {
		t.Fatalf("TS_TEST_DATABASE_URL must be a postgres:// URL")
	}
	u.Path = "/" + dbName
	pool, err := Open(ctx, u.String())
	if err != nil {
		t.Fatalf("open test pool: %v", err)
	}
	t.Cleanup(func() {
		pool.Close()
		if _, err := admin.Exec(ctx, "DROP DATABASE "+name+" WITH (FORCE)"); err != nil {
			t.Errorf("drop test database: %v", err)
		}
		admin.Close()
	})
	return pool
}

func migratedTestDB(t *testing.T) *pgxpool.Pool {
	t.Helper()
	pool := newTestDB(t)
	if err := Migrate(context.Background(), pool); err != nil {
		t.Fatalf("migrate: %v", err)
	}
	return pool
}

func embeddedVersions(t *testing.T) []string {
	t.Helper()
	files, err := loadMigrations(migrations.FS)
	if err != nil {
		t.Fatal(err)
	}
	var versions []string
	for _, m := range files {
		versions = append(versions, m.version)
	}
	return versions
}

func appliedVersions(t *testing.T, pool *pgxpool.Pool) []string {
	t.Helper()
	rows, err := pool.Query(context.Background(),
		"SELECT version FROM schema_migrations WHERE applied_at IS NOT NULL ORDER BY version")
	if err != nil {
		t.Fatal(err)
	}
	versions, err := pgx.CollectRows(rows, pgx.RowTo[string])
	if err != nil {
		t.Fatal(err)
	}
	return versions
}

func TestOpenRejectsBadURLWithoutEchoingIt(t *testing.T) {
	_, err := Open(context.Background(), "postgres://u:must-not-leak@[bad")
	if err == nil {
		t.Fatal("expected an error for an unparsable URL")
	}
	if got := err.Error(); got != "storage: invalid database URL" {
		t.Fatalf("error leaks detail: %q", got)
	}
}

func TestMigrateIsIdempotent(t *testing.T) {
	pool := newTestDB(t)
	ctx := context.Background()

	for run := 1; run <= 2; run++ {
		if err := Migrate(ctx, pool); err != nil {
			t.Fatalf("run %d: %v", run, err)
		}
	}

	want := embeddedVersions(t)
	if len(want) == 0 || want[0] != "0001_init" {
		t.Fatalf("embedded migrations = %v, want to start with 0001_init", want)
	}
	if got := appliedVersions(t, pool); !slices.Equal(got, want) {
		t.Fatalf("schema_migrations = %v, want %v (one row per file, no duplicates)", got, want)
	}
}

func TestMigrateConcurrentRunnersAreSerialized(t *testing.T) {
	pool := newTestDB(t)
	ctx := context.Background()

	const runners = 4
	errs := make([]error, runners)
	var wg sync.WaitGroup
	for i := range runners {
		wg.Go(func() { errs[i] = Migrate(ctx, pool) })
	}
	wg.Wait()
	for i, err := range errs {
		if err != nil {
			t.Fatalf("runner %d: %v", i, err)
		}
	}
	if got, want := appliedVersions(t, pool), embeddedVersions(t); !slices.Equal(got, want) {
		t.Fatalf("schema_migrations = %v, want %v", got, want)
	}
}

func TestMigrateRefusesChangedAppliedMigration(t *testing.T) {
	pool := migratedTestDB(t)
	ctx := context.Background()

	tampered := fstest.MapFS{
		"0001_init.sql": {Data: []byte("-- edited after merge\nCREATE TABLE should_not_exist (id int);\n")},
	}
	err := migrate(ctx, pool, tampered)
	if !errors.Is(err, ErrChecksumMismatch) {
		t.Fatalf("migrate with edited file: err = %v, want ErrChecksumMismatch", err)
	}

	var exists bool
	if err := pool.QueryRow(ctx, "SELECT to_regclass('should_not_exist') IS NOT NULL").Scan(&exists); err != nil {
		t.Fatal(err)
	}
	if exists {
		t.Fatal("edited migration body was executed")
	}
}

func TestMigrateRollsBackFailedMigration(t *testing.T) {
	pool := migratedTestDB(t)
	ctx := context.Background()

	broken := fstest.MapFS{
		"0001_init.sql":   {Data: mustReadEmbedded(t, "0001_init.sql")},
		"9999_broken.sql": {Data: []byte("CREATE TABLE half_done (id int);\nSELECT * FROM no_such_table;\n")},
	}
	if err := migrate(ctx, pool, broken); err == nil {
		t.Fatal("expected the broken migration to fail")
	}

	var halfDone bool
	var recorded int
	if err := pool.QueryRow(ctx, `SELECT to_regclass('half_done') IS NOT NULL,
		(SELECT count(*) FROM schema_migrations WHERE version = '9999_broken')`).Scan(&halfDone, &recorded); err != nil {
		t.Fatal(err)
	}
	if halfDone || recorded != 0 {
		t.Fatalf("failed migration left state behind: table=%v recorded=%d", halfDone, recorded)
	}
}

func mustReadEmbedded(t *testing.T, name string) []byte {
	t.Helper()
	b, err := migrations.FS.ReadFile(name)
	if err != nil {
		t.Fatal(err)
	}
	return b
}

func countUsers(t *testing.T, pool *pgxpool.Pool, handle string) int {
	t.Helper()
	var n int
	if err := pool.QueryRow(context.Background(), "SELECT count(*) FROM users WHERE handle = $1", handle).Scan(&n); err != nil {
		t.Fatal(err)
	}
	return n
}

const insertUser = "INSERT INTO users (handle, display_name, password_hash) VALUES ($1, $1, 'x')"

func TestWithTx(t *testing.T) {
	pool := migratedTestDB(t)
	ctx := context.Background()

	t.Run("commits on nil", func(t *testing.T) {
		err := WithTx(ctx, pool, func(tx pgx.Tx) error {
			_, err := tx.Exec(ctx, insertUser, "tx_commit")
			return err
		})
		if err != nil {
			t.Fatal(err)
		}
		if n := countUsers(t, pool, "tx_commit"); n != 1 {
			t.Fatalf("rows = %d, want 1", n)
		}
	})

	t.Run("rolls back on error", func(t *testing.T) {
		sentinel := errors.New("stop")
		err := WithTx(ctx, pool, func(tx pgx.Tx) error {
			if _, err := tx.Exec(ctx, insertUser, "tx_error"); err != nil {
				return err
			}
			return sentinel
		})
		if !errors.Is(err, sentinel) {
			t.Fatalf("err = %v, want the callback's error", err)
		}
		if n := countUsers(t, pool, "tx_error"); n != 0 {
			t.Fatalf("rows = %d, want 0", n)
		}
	})

	t.Run("rolls back and re-panics on panic", func(t *testing.T) {
		func() {
			defer func() {
				if p := recover(); p != "boom" {
					t.Fatalf("recovered %v, want the original panic", p)
				}
			}()
			_ = WithTx(ctx, pool, func(tx pgx.Tx) error {
				if _, err := tx.Exec(ctx, insertUser, "tx_panic"); err != nil {
					return err
				}
				panic("boom")
			})
		}()
		if n := countUsers(t, pool, "tx_panic"); n != 0 {
			t.Fatalf("rows = %d, want 0", n)
		}
	})
}
