// Package storage has no repository layer by design: each component writes its own queries,
// apart from small shared helpers such as InsertNotification.
package storage

import (
	"context"
	"errors"
	"fmt"
	"regexp"
	"strings"

	"github.com/jackc/pgx/v5"
	"github.com/jackc/pgx/v5/pgconn"
	"github.com/jackc/pgx/v5/pgxpool"

	"github.com/asia-hokak/token-splitwise/server/internal/accounting"
)

type Querier interface {
	Exec(ctx context.Context, sql string, args ...any) (pgconn.CommandTag, error)
	Query(ctx context.Context, sql string, args ...any) (pgx.Rows, error)
	QueryRow(ctx context.Context, sql string, args ...any) pgx.Row
}

var (
	_ Querier = (*pgxpool.Pool)(nil)
	_ Querier = pgx.Tx(nil)
)

// Open never puts databaseURL in an error: it usually carries a password.
func Open(ctx context.Context, databaseURL string) (*pgxpool.Pool, error) {
	cfg, err := pgxpool.ParseConfig(databaseURL)
	if err != nil {
		return nil, errors.New("storage: invalid database URL")
	}
	if !setsJIT(cfg.ConnConfig.RuntimeParams) {
		// JIT compiling cost hundreds of ms per GET /borrow; these short queries never earn it back.
		// A SET, not a startup parameter: PgBouncer refuses startup parameters it does not track.
		cfg.AfterConnect = func(ctx context.Context, conn *pgx.Conn) error {
			_, err := conn.Exec(ctx, "SET jit = off")
			return err
		}
	}
	pool, err := pgxpool.NewWithConfig(ctx, cfg)
	if err != nil {
		return nil, fmt.Errorf("storage: create pool: %w", err)
	}
	if err := pool.Ping(ctx); err != nil {
		pool.Close()
		return nil, fmt.Errorf("storage: ping database: %w", err)
	}
	return pool, nil
}

// The forms PostgreSQL accepts in options: -c jit=on, -cjit=on, --jit=on.
var jitInOptions = regexp.MustCompile(`(?i)(^|\s)(-c\s*|--)jit=`)

func setsJIT(runtimeParams map[string]string) bool {
	for name := range runtimeParams {
		if strings.EqualFold(name, "jit") {
			return true
		}
	}
	return jitInOptions.MatchString(runtimeParams["options"])
}

// WithTx commits when fn returns nil and rolls back on an error or panic, re-raising the panic.
func WithTx(ctx context.Context, pool *pgxpool.Pool, fn func(pgx.Tx) error) (err error) {
	tx, err := pool.Begin(ctx)
	if err != nil {
		return fmt.Errorf("storage: begin: %w", err)
	}
	defer func() {
		if p := recover(); p != nil {
			_ = tx.Rollback(ctx)
			panic(p)
		}
	}()

	if err := fn(tx); err != nil {
		if rbErr := tx.Rollback(ctx); rbErr != nil {
			return errors.Join(err, fmt.Errorf("storage: rollback: %w", rbErr))
		}
		return err
	}
	if err := tx.Commit(ctx); err != nil {
		return fmt.Errorf("storage: commit: %w", err)
	}
	return nil
}

func IsUniqueViolation(err error, constraint string) bool {
	var pgErr *pgconn.PgError
	return errors.As(err, &pgErr) && pgErr.Code == "23505" && pgErr.ConstraintName == constraint
}

// NumericOverflow maps SQLSTATE 22003 to accounting.ErrOverflow.
func NumericOverflow(err error) error {
	if pgErr, ok := errors.AsType[*pgconn.PgError](err); ok && pgErr.Code == "22003" {
		return accounting.ErrOverflow
	}
	return err
}
