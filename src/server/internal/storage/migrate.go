package storage

import (
	"bytes"
	"context"
	"crypto/sha256"
	"errors"
	"fmt"
	"io/fs"
	"strings"

	"github.com/jackc/pgx/v5"
	"github.com/jackc/pgx/v5/pgxpool"

	"github.com/asia-hokak/token-splitwise/server/migrations"
)

// migrationLockID is the pg_advisory_xact_lock key that serialises migration runs across
// processes. Any fixed value works; this one is "tsmigrat" in ASCII.
const migrationLockID int64 = 0x74736d6967726174

// ErrChecksumMismatch means an already-applied migration file has been edited. Merged
// migrations are immutable: fix forward with a new file instead.
var ErrChecksumMismatch = errors.New("storage: applied migration has changed")

type migration struct {
	version  string // file name without ".sql", e.g. "0001_init"
	sql      string
	checksum [sha256.Size]byte
}

// Migrate applies the embedded src/server/migrations/*.sql files that have not been applied yet,
// in filename order, each in its own transaction. It is safe to call on every start and
// from several processes at once.
func Migrate(ctx context.Context, pool *pgxpool.Pool) error {
	return migrate(ctx, pool, migrations.FS)
}

func migrate(ctx context.Context, pool *pgxpool.Pool, fsys fs.FS) error {
	files, err := loadMigrations(fsys)
	if err != nil {
		return err
	}
	for _, m := range files {
		if err := WithTx(ctx, pool, func(tx pgx.Tx) error { return applyMigration(ctx, tx, m) }); err != nil {
			return fmt.Errorf("storage: migration %s: %w", m.version, err)
		}
	}
	return nil
}

// loadMigrations returns the *.sql files of fsys in filename order (fs.ReadDir sorts).
func loadMigrations(fsys fs.FS) ([]migration, error) {
	entries, err := fs.ReadDir(fsys, ".")
	if err != nil {
		return nil, fmt.Errorf("storage: read migrations: %w", err)
	}
	var out []migration
	for _, e := range entries {
		name := e.Name()
		if e.IsDir() || !strings.HasSuffix(name, ".sql") {
			continue
		}
		body, err := fs.ReadFile(fsys, name)
		if err != nil {
			return nil, fmt.Errorf("storage: read migration %s: %w", name, err)
		}
		out = append(out, migration{
			version:  strings.TrimSuffix(name, ".sql"),
			sql:      string(body),
			checksum: sha256.Sum256(body),
		})
	}
	return out, nil
}

// applyMigration runs one migration unless it is already recorded. The advisory lock is
// taken first so concurrent runners queue here, and the bookkeeping table is created under
// the same lock so its creation cannot race either.
func applyMigration(ctx context.Context, tx pgx.Tx, m migration) error {
	if _, err := tx.Exec(ctx, "SELECT pg_advisory_xact_lock($1)", migrationLockID); err != nil {
		return fmt.Errorf("lock: %w", err)
	}
	if _, err := tx.Exec(ctx, `CREATE TABLE IF NOT EXISTS schema_migrations (
		version    text PRIMARY KEY,
		checksum   bytea NOT NULL,
		applied_at timestamptz NOT NULL DEFAULT now()
	)`); err != nil {
		return fmt.Errorf("create schema_migrations: %w", err)
	}

	var applied []byte
	err := tx.QueryRow(ctx, "SELECT checksum FROM schema_migrations WHERE version = $1", m.version).Scan(&applied)
	switch {
	case err == nil:
		if !bytes.Equal(applied, m.checksum[:]) {
			return ErrChecksumMismatch
		}
		return nil
	case !errors.Is(err, pgx.ErrNoRows):
		return fmt.Errorf("read schema_migrations: %w", err)
	}

	// No arguments, so pgx uses the simple protocol, which accepts a multi-statement file.
	if _, err := tx.Exec(ctx, m.sql); err != nil {
		return err
	}
	if _, err := tx.Exec(ctx, "INSERT INTO schema_migrations (version, checksum) VALUES ($1, $2)",
		m.version, m.checksum[:]); err != nil {
		return fmt.Errorf("record: %w", err)
	}
	return nil
}
