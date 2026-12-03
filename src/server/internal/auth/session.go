package auth

import (
	"context"
	"crypto/rand"
	"crypto/sha256"
	"crypto/subtle"
	"encoding/base64"
	"errors"
	"fmt"
	"strings"
	"time"
	"unicode/utf8"

	"github.com/jackc/pgx/v5"

	"github.com/asia-hokak/token-splitwise/server/internal/storage"
)

const (
	sessionPrefix = "tss_"
	apiKeyPrefix  = "tsk_"
	// prefix + base64url(32 bytes) without padding
	tokenLen = 4 + 43

	// sessionTTL is fixed: sessions are not extended on use.
	sessionTTL = 14 * 24 * time.Hour

	maxSessions = 50
)

// 256 bits of entropy make an unsalted SHA-256 sufficient for storage.
func newToken(prefix string) (token string, digest []byte) {
	token = prefix + base64.RawURLEncoding.EncodeToString(randomBytes(32))
	sum := sha256.Sum256([]byte(token))
	return token, sum[:]
}

func randomBytes(n int) []byte {
	b := make([]byte, n)
	_, _ = rand.Read(b) // never returns an error; it crashes the program instead
	return b
}

// nil for anything that cannot be ours, so garbage never reaches the database.
func digestOf(token, prefix string) []byte {
	if len(token) != tokenLen || !strings.HasPrefix(token, prefix) {
		return nil
	}
	sum := sha256.Sum256([]byte(token))
	return sum[:]
}

type session struct {
	ID        string
	Token     string // bearer secret: hand to the client once, never log or store
	ExpiresAt time.Time
}

func (s *Service) register(ctx context.Context, clientIP, handle, displayName, password string) (user, session, error) {
	if err := checkHandle(handle); err != nil {
		return user{}, session{}, err
	}
	if err := checkText("display_name", displayName, 64); err != nil {
		return user{}, session{}, err
	}
	if err := checkNewPassword("password", password); err != nil {
		return user{}, session{}, err
	}
	hash, err := s.hashPassword(ctx, clientIP, password)
	if err != nil {
		return user{}, session{}, err
	}

	var u user
	var sess session
	err = storage.WithTx(ctx, s.pool, func(tx pgx.Tx) error {
		err := tx.QueryRow(ctx, `INSERT INTO users (handle, display_name, password_hash) VALUES ($1, $2, $3)
			RETURNING id, handle, display_name, created_at`, handle, displayName, hash,
		).Scan(&u.ID, &u.Handle, &u.DisplayName, &u.CreatedAt)
		if storage.IsUniqueViolation(err, "users_handle_key") {
			return conflict("That handle is taken; pick another.")
		}
		if err != nil {
			return fmt.Errorf("auth: insert user: %w", err)
		}
		sess, _, err = createSession(ctx, tx, u.ID)
		return err
	})
	if err != nil {
		return user{}, session{}, err
	}
	return u, sess, nil
}

func (s *Service) login(ctx context.Context, clientIP, handle, password string) (user, session, error) {
	if err := checkHandle(handle); err != nil {
		return user{}, session{}, err
	}
	if n := utf8.RuneCountInString(password); n < 1 || n > 256 {
		return user{}, session{}, invalid("password", "must be 1-256 characters")
	}

	var u user
	var hash string
	err := s.pool.QueryRow(ctx,
		`SELECT id, handle, display_name, created_at, password_hash FROM users WHERE handle = $1`, handle,
	).Scan(&u.ID, &u.Handle, &u.DisplayName, &u.CreatedAt, &hash)
	known := err == nil
	if errors.Is(err, pgx.ErrNoRows) {
		hash = dummyHash()
	} else if err != nil {
		return user{}, session{}, fmt.Errorf("auth: find user: %w", err)
	}
	ok, err := s.verifyPassword(ctx, clientIP, hash, password)
	if err != nil {
		return user{}, session{}, err
	}
	if !ok || !known {
		return user{}, session{}, errUnauthenticated
	}
	var sess session
	var evicted []string
	err = storage.WithTx(ctx, s.pool, func(tx pgx.Tx) (err error) {
		sess, evicted, err = createSession(ctx, tx, u.ID)
		return err
	})
	if err != nil {
		return user{}, session{}, err
	}
	s.sessionsRevoked(u.ID, evicted)
	return u, sess, nil
}

// createSession keeps the user's maxSessions newest live sessions and deletes the rest,
// dead ones included, so the cap also bounds the rows a user can accumulate. It returns the
// ids it deleted.
func createSession(ctx context.Context, tx pgx.Tx, userID string) (session, []string, error) {
	if err := lockUser(ctx, tx, userID); err != nil {
		return session{}, nil, err
	}
	token, digest := newToken(sessionPrefix)
	sess := session{Token: token}
	err := tx.QueryRow(ctx, `INSERT INTO sessions (user_id, token_hash, expires_at)
		VALUES ($1, $2, now() + make_interval(secs => $3)) RETURNING id, expires_at`,
		userID, digest, sessionTTL.Seconds(),
	).Scan(&sess.ID, &sess.ExpiresAt)
	if err != nil {
		return session{}, nil, fmt.Errorf("auth: insert session: %w", err)
	}
	// uuidv7 ids are time-ordered; created_at is the transaction start, which a lock wait skews.
	evicted, err := sessionIDs(ctx, tx, `DELETE FROM sessions WHERE user_id = $1 AND id NOT IN (
			SELECT id FROM sessions WHERE user_id = $1 AND revoked_at IS NULL AND expires_at > now()
			ORDER BY id DESC LIMIT $2) RETURNING id::text`, userID, maxSessions)
	if err != nil {
		return session{}, nil, fmt.Errorf("auth: evict sessions: %w", err)
	}
	return sess, evicted, nil
}

func sessionIDs(ctx context.Context, q storage.Querier, sql string, args ...any) ([]string, error) {
	rows, err := q.Query(ctx, sql, args...)
	if err != nil {
		return nil, err
	}
	return pgx.CollectRows(rows, pgx.RowTo[string])
}

// lockUser serialises a user's capped inserts so two of them cannot both see room. NO KEY
// UPDATE leaves inserts that only reference the user unblocked.
func lockUser(ctx context.Context, tx pgx.Tx, userID string) error {
	if _, err := tx.Exec(ctx, `SELECT 1 FROM users WHERE id = $1 FOR NO KEY UPDATE`, userID); err != nil {
		return fmt.Errorf("auth: lock user: %w", err)
	}
	return nil
}

func (s *Service) AuthenticateSession(ctx context.Context, token string) (userID, sessionID string, err error) {
	digest := digestOf(token, sessionPrefix)
	if digest == nil {
		return "", "", errUnauthenticated
	}
	var stored []byte
	err = s.pool.QueryRow(ctx, `SELECT id, user_id, token_hash FROM sessions
		WHERE token_hash = $1 AND revoked_at IS NULL AND expires_at > now()`, digest,
	).Scan(&sessionID, &userID, &stored)
	if errors.Is(err, pgx.ErrNoRows) {
		return "", "", errUnauthenticated
	}
	if err != nil {
		return "", "", fmt.Errorf("auth: find session: %w", err)
	}
	if subtle.ConstantTimeCompare(stored, digest) != 1 {
		return "", "", errUnauthenticated
	}
	return userID, sessionID, nil
}

func (s *Service) logout(ctx context.Context, userID, sessionID string) error {
	if !isUUID(sessionID) {
		return nil
	}
	revoked, err := sessionIDs(ctx, s.pool, `UPDATE sessions SET revoked_at = now()
		WHERE id = $1 AND user_id = $2 AND revoked_at IS NULL RETURNING id::text`, sessionID, userID)
	if err != nil {
		return fmt.Errorf("auth: revoke session: %w", err)
	}
	s.sessionsRevoked(userID, revoked)
	return nil
}

// logoutAll revokes every session of the user except keepSessionID; "" keeps none.
func (s *Service) logoutAll(ctx context.Context, userID, keepSessionID string) error {
	revoked, err := revokeSessions(ctx, s.pool, userID, keepSessionID)
	if err != nil {
		return err
	}
	s.sessionsRevoked(userID, revoked)
	return nil
}

func revokeSessions(ctx context.Context, q storage.Querier, userID, keepSessionID string) ([]string, error) {
	var keep any
	if isUUID(keepSessionID) {
		keep = keepSessionID
	}
	revoked, err := sessionIDs(ctx, q, `UPDATE sessions SET revoked_at = now()
		WHERE user_id = $1 AND revoked_at IS NULL AND id IS DISTINCT FROM $2::uuid RETURNING id::text`, userID, keep)
	if err != nil {
		return nil, fmt.Errorf("auth: revoke sessions: %w", err)
	}
	return revoked, nil
}
