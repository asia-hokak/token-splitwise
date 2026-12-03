package management

import (
	"context"
	"log/slog"
	"time"

	"github.com/jackc/pgx/v5/pgxpool"
)

const (
	purgeInterval = 10 * time.Minute
	purgeBatch    = 10_000
)

// The backstop for expired rows nothing else deletes. Batches by ctid keep each statement's
// locks short, and a row updated meanwhile (a stale claim taken over) gets a new ctid, so it
// is not deleted.
var purgeStatements = []string{
	`DELETE FROM sessions WHERE ctid IN (
		SELECT ctid FROM sessions WHERE expires_at < now() LIMIT $1)`,
	// The same 24 hours after which claimIdempotencyKey lets a key be reused.
	`DELETE FROM idempotency_keys WHERE ctid IN (
		SELECT ctid FROM idempotency_keys WHERE created_at < now() - interval '24 hours' LIMIT $1)`,
}

func runPurge(ctx context.Context, pool *pgxpool.Pool, every time.Duration) {
	t := time.NewTicker(every)
	defer t.Stop()
	for {
		if err := purge(ctx, pool, purgeBatch); err != nil && ctx.Err() == nil {
			slog.ErrorContext(ctx, "management: purge failed", "error", err)
		}
		select {
		case <-ctx.Done():
			return
		case <-t.C:
		}
	}
}

func purge(ctx context.Context, pool *pgxpool.Pool, batch int) error {
	for _, q := range purgeStatements {
		for {
			tag, err := pool.Exec(ctx, q, batch)
			if err != nil {
				return err
			}
			if tag.RowsAffected() < int64(batch) {
				break
			}
		}
	}
	return nil
}
