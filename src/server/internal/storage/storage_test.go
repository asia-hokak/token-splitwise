package storage_test

import (
	"context"
	"errors"
	"io/fs"
	"net/url"
	"os"
	"slices"
	"strings"
	"sync"
	"testing"
	"testing/fstest"

	"github.com/jackc/pgx/v5"
	"github.com/jackc/pgx/v5/pgxpool"

	"github.com/asia-hokak/token-splitwise/server/internal/storage"
	"github.com/asia-hokak/token-splitwise/server/internal/storage/storagetest"
	"github.com/asia-hokak/token-splitwise/server/migrations"
)

func embeddedVersions(t *testing.T) []string {
	t.Helper()
	files, err := fs.Glob(migrations.FS, "*.sql") // sorted, as Migrate applies them
	if err != nil {
		t.Fatal(err)
	}
	var versions []string
	for _, name := range files {
		versions = append(versions, strings.TrimSuffix(name, ".sql"))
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
	_, err := storage.Open(context.Background(), "postgres://u:must-not-leak@[bad")
	if err == nil {
		t.Fatal("expected an error for an unparsable URL")
	}
	if got := err.Error(); got != "storage: invalid database URL" {
		t.Fatalf("error leaks detail: %q", got)
	}
}

func TestMigrateIsIdempotent(t *testing.T) {
	pool := storagetest.NewEmptyDB(t)
	ctx := context.Background()

	for run := 1; run <= 2; run++ {
		if err := storage.Migrate(ctx, pool); err != nil {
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
	pool := storagetest.NewEmptyDB(t)
	ctx := context.Background()

	const runners = 4
	errs := make([]error, runners)
	var wg sync.WaitGroup
	for i := range runners {
		wg.Go(func() { errs[i] = storage.Migrate(ctx, pool) })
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
	pool := storagetest.NewDB(t)
	ctx := context.Background()

	tampered := fstest.MapFS{
		"0001_init.sql": {Data: []byte("-- edited after merge\nCREATE TABLE should_not_exist (id int);\n")},
	}
	err := storage.MigrateFS(ctx, pool, tampered)
	if !errors.Is(err, storage.ErrChecksumMismatch) {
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
	pool := storagetest.NewDB(t)
	ctx := context.Background()

	broken := fstest.MapFS{
		"0001_init.sql":   {Data: mustReadEmbedded(t, "0001_init.sql")},
		"9999_broken.sql": {Data: []byte("CREATE TABLE half_done (id int);\nSELECT * FROM no_such_table;\n")},
	}
	if err := storage.MigrateFS(ctx, pool, broken); err == nil {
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
	pool := storagetest.NewDB(t)
	ctx := context.Background()

	t.Run("commits on nil", func(t *testing.T) {
		err := storage.WithTx(ctx, pool, func(tx pgx.Tx) error {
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
		err := storage.WithTx(ctx, pool, func(tx pgx.Tx) error {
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
			_ = storage.WithTx(ctx, pool, func(tx pgx.Tx) error {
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

func TestOpenTurnsJITOffUnlessTheURLSetsIt(t *testing.T) {
	base := os.Getenv("TS_TEST_DATABASE_URL")
	if base == "" {
		t.Skip("TS_TEST_DATABASE_URL is not set; skipping PostgreSQL integration test")
	}
	ctx := context.Background()

	for _, tc := range []struct{ name, param, value, want string }{
		{"plain URL", "", "", "off"},
		{"jit parameter", "jit", "on", "on"},
		{"jit parameter in upper case", "JIT", "on", "on"},
		{"options -c jit", "options", "-c jit=on", "on"},
		{"options -cjit", "options", "-cjit=on", "on"},
		{"options --jit", "options", "--jit=on", "on"},
		{"options setting another jit knob", "options", "-c jit_above_cost=1", "off"},
	} {
		t.Run(tc.name, func(t *testing.T) {
			u, err := url.Parse(base)
			if err != nil {
				t.Fatal("TS_TEST_DATABASE_URL must be a postgres:// URL")
			}
			if tc.param != "" {
				q := u.Query()
				q.Set(tc.param, tc.value)
				// libpq and pgx read '+' literally, not as a space.
				u.RawQuery = strings.ReplaceAll(q.Encode(), "+", "%20")
			}
			pool, err := storage.Open(ctx, u.String())
			if err != nil {
				t.Fatal(err)
			}
			defer pool.Close()
			var got string
			if err := pool.QueryRow(ctx, "SHOW jit").Scan(&got); err != nil {
				t.Fatal(err)
			}
			if got != tc.want {
				t.Fatalf("SHOW jit = %q, want %q", got, tc.want)
			}
		})
	}
}

// PgBouncer rejects startup parameters it does not know, jit among them.
func TestOpenSendsNoJITStartupParameter(t *testing.T) {
	base := os.Getenv("TS_TEST_DATABASE_URL")
	if base == "" {
		t.Skip("TS_TEST_DATABASE_URL is not set; skipping PostgreSQL integration test")
	}
	ctx := context.Background()
	pool, err := storage.Open(ctx, base)
	if err != nil {
		t.Fatal(err)
	}
	defer pool.Close()

	for name := range pool.Config().ConnConfig.RuntimeParams {
		if strings.EqualFold(name, "jit") {
			t.Fatalf("startup parameters include %q", name)
		}
	}
	var got string
	if err := pool.QueryRow(ctx, "SHOW jit").Scan(&got); err != nil {
		t.Fatal(err)
	}
	if got != "off" {
		t.Fatalf("SHOW jit = %q, want off", got)
	}
}
