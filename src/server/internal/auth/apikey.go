package auth

import (
	"context"
	"crypto/subtle"
	"errors"
	"fmt"
	"time"

	"github.com/jackc/pgx/v5"

	"github.com/asia-hokak/token-splitwise/server/internal/storage"
)

// Stored in clear: "tsk_" + 48 bits, leaving 208 secret bits.
const apiKeyDisplayPrefix = 12

// Counts unrevoked keys only; revoking one frees a slot.
const maxAPIKeys = 25

var errTooManyAPIKeys = fmt.Errorf("%w: api key limit reached", errConflict)

// Throttles last_used_at so the proxy hot path does not write on every request.
const lastUsedGranularity = time.Minute

type apiKey struct {
	ID         string
	Name       string
	Prefix     string
	CreatedAt  time.Time
	LastUsedAt *time.Time
}

// createAPIKey is the only place the secret is ever returned; only its hash is stored.
func (s *Service) createAPIKey(ctx context.Context, userID, name string) (apiKey, string, error) {
	if err := checkText("name", name, 64); err != nil {
		return apiKey{}, "", err
	}
	secret, digest := newToken(apiKeyPrefix)
	k := apiKey{Name: name, Prefix: secret[:apiKeyDisplayPrefix]}
	err := storage.WithTx(ctx, s.pool, func(tx pgx.Tx) error {
		if err := lockUser(ctx, tx, userID); err != nil {
			return err
		}
		var active int
		if err := tx.QueryRow(ctx, `SELECT count(*) FROM api_keys WHERE user_id = $1 AND revoked_at IS NULL`,
			userID).Scan(&active); err != nil {
			return fmt.Errorf("auth: count api keys: %w", err)
		}
		if active >= maxAPIKeys {
			return errTooManyAPIKeys
		}
		err := tx.QueryRow(ctx, `INSERT INTO api_keys (user_id, name, prefix, key_hash)
			VALUES ($1, $2, $3, $4) RETURNING id, created_at`, userID, name, k.Prefix, digest,
		).Scan(&k.ID, &k.CreatedAt)
		if err != nil {
			return fmt.Errorf("auth: insert api key: %w", err)
		}
		return nil
	})
	if err != nil {
		return apiKey{}, "", err
	}
	return k, secret, nil
}

// Every List method returns up to limit+1 rows so the caller can tell whether a next page exists.
func (s *Service) listAPIKeys(ctx context.Context, userID string, limit int, cursor string) ([]apiKey, error) {
	after, err := cursorArg(cursor)
	if err != nil {
		return nil, err
	}
	rows, err := s.pool.Query(ctx, `SELECT id, name, prefix, created_at, last_used_at FROM api_keys
		WHERE user_id = $1 AND revoked_at IS NULL AND ($2::uuid IS NULL OR id < $2)
		ORDER BY id DESC LIMIT $3`, userID, after, limit+1)
	if err != nil {
		return nil, fmt.Errorf("auth: list api keys: %w", err)
	}
	keys, err := pgx.CollectRows(rows, func(r pgx.CollectableRow) (apiKey, error) {
		var k apiKey
		err := r.Scan(&k.ID, &k.Name, &k.Prefix, &k.CreatedAt, &k.LastUsedAt)
		return k, err
	})
	if err != nil {
		return nil, fmt.Errorf("auth: list api keys: %w", err)
	}
	return keys, nil
}

func (s *Service) revokeAPIKey(ctx context.Context, userID, keyID string) error {
	if !isUUID(keyID) {
		return errNotFound
	}
	tag, err := s.pool.Exec(ctx, `UPDATE api_keys SET revoked_at = now()
		WHERE id = $1 AND user_id = $2 AND revoked_at IS NULL`, keyID, userID)
	if err != nil {
		return fmt.Errorf("auth: revoke api key: %w", err)
	}
	if tag.RowsAffected() == 0 {
		return errNotFound
	}
	return nil
}

func (s *Service) AuthenticateProxyKey(ctx context.Context, key string) (userID string, err error) {
	digest := digestOf(key, apiKeyPrefix)
	if digest == nil {
		return "", errUnauthenticated
	}
	var id string
	var stored []byte
	var stale bool
	err = s.pool.QueryRow(ctx, `SELECT id, user_id, key_hash,
			last_used_at IS NULL OR last_used_at < now() - make_interval(secs => $2)
		FROM api_keys WHERE key_hash = $1 AND revoked_at IS NULL`, digest, lastUsedGranularity.Seconds(),
	).Scan(&id, &userID, &stored, &stale)
	if errors.Is(err, pgx.ErrNoRows) {
		return "", errUnauthenticated
	}
	if err != nil {
		return "", fmt.Errorf("auth: find api key: %w", err)
	}
	if subtle.ConstantTimeCompare(stored, digest) != 1 {
		return "", errUnauthenticated
	}
	if stale {
		// Re-testing staleness makes concurrent requests write at most once.
		_, err = s.pool.Exec(ctx, `UPDATE api_keys SET last_used_at = now()
			WHERE id = $1 AND (last_used_at IS NULL OR last_used_at < now() - make_interval(secs => $2))`,
			id, lastUsedGranularity.Seconds())
		if err != nil {
			return "", fmt.Errorf("auth: touch api key: %w", err)
		}
	}
	return userID, nil
}
