// Package auth owns users, sessions, proxy keys, friends and groups.
package auth

import (
	"context"
	"errors"
	"fmt"
	"maps"
	"regexp"
	"slices"
	"strings"
	"sync"
	"time"
	"unicode/utf8"

	"github.com/jackc/pgx/v5"
	"github.com/jackc/pgx/v5/pgconn"
	"github.com/jackc/pgx/v5/pgxpool"

	"github.com/asia-hokak/token-splitwise/server/internal/management/api"
)

var (
	// errUnauthenticated never says which credential check failed. It is api's value so
	// management's middleware recognises it.
	errUnauthenticated = api.ErrUnauthenticated
	// errNotFound also covers objects the principal may not see.
	errNotFound  = errors.New("auth: not found")
	errConflict  = errors.New("auth: conflict")
	errForbidden = errors.New("auth: forbidden")
)

// validationError maps contract field names to client-safe messages.
type validationError struct {
	Fields map[string]string
}

func (e *validationError) Error() string {
	return "auth: invalid " + strings.Join(slices.Sorted(maps.Keys(e.Fields)), ", ")
}

func invalid(field, message string) error {
	return &validationError{Fields: map[string]string{field: message}}
}

// conflictError is errConflict with a message the handler shows the caller as is.
type conflictError struct{ message string }

func (e *conflictError) Error() string        { return "auth: conflict: " + e.message }
func (e *conflictError) Is(target error) bool { return target == errConflict }

func conflict(message string) error { return &conflictError{message} }

// ShareRevoker runs in the caller's tx, so a failed revocation rolls the relationship change back.
type ShareRevoker interface {
	RevokeDirectShares(ctx context.Context, tx pgx.Tx, a, b string) error
	RevokeGroupShares(ctx context.Context, tx pgx.Tx, groupID, lenderID string) error
}

type Service struct {
	pool    *pgxpool.Pool
	revoker ShareRevoker
	// Each argon2id run holds 64 MiB; unbounded concurrent logins could exhaust memory.
	kdfSlots chan struct{}
	// One slot per client IP, so a few addresses cannot hold every slot and lock out sign-in.
	kdfMu   sync.Mutex
	kdfByIP map[string]*kdfIP
	// OnSessionsRevoked, if set before serving, runs after a revocation or eviction commits,
	// so open streams of those sessions end at once. It must not block.
	OnSessionsRevoked func(userID string, sessionIDs []string)
}

func (s *Service) sessionsRevoked(userID string, sessionIDs []string) {
	if len(sessionIDs) > 0 && s.OnSessionsRevoked != nil {
		s.OnSessionsRevoked(userID, sessionIDs)
	}
}

func New(pool *pgxpool.Pool, revoker ShareRevoker) *Service {
	if pool == nil || revoker == nil {
		panic("auth.New: pool and revoker are required")
	}
	dummyHash() // so the first unknown-handle login is not measurably slower
	return &Service{pool: pool, revoker: revoker, kdfSlots: make(chan struct{}, maxConcurrentKDF), kdfByIP: map[string]*kdfIP{}}
}

type user struct {
	ID          string
	Handle      string
	DisplayName string
	CreatedAt   time.Time
}

type userRef struct {
	ID          string
	Handle      string
	DisplayName string
}

func (s *Service) user(ctx context.Context, userID string) (user, error) {
	if !isUUID(userID) {
		return user{}, errNotFound
	}
	var u user
	err := s.pool.QueryRow(ctx,
		`SELECT id, handle, display_name, created_at FROM users WHERE id = $1`, userID,
	).Scan(&u.ID, &u.Handle, &u.DisplayName, &u.CreatedAt)
	if errors.Is(err, pgx.ErrNoRows) {
		return user{}, errNotFound
	}
	if err != nil {
		return user{}, fmt.Errorf("auth: get user: %w", err)
	}
	return u, nil
}

var (
	handlePattern = regexp.MustCompile(`^[a-z0-9_]{3,32}$`)
	uuidPattern   = regexp.MustCompile(`^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$`)
)

// A malformed id must not reach SQL, where it would be a 500 instead of a 404.
func isUUID(s string) bool { return uuidPattern.MatchString(s) }

func checkHandle(s string) error {
	if !handlePattern.MatchString(s) {
		return invalid("handle", "must be 3-32 characters of a-z, 0-9 or _")
	}
	return nil
}

func checkText(field, s string, max int) error {
	if !utf8.ValidString(s) || strings.TrimSpace(s) == "" {
		return invalid(field, "must not be empty")
	}
	if utf8.RuneCountInString(s) > max {
		return invalid(field, fmt.Sprintf("must be at most %d characters", max))
	}
	return nil
}

func cursorArg(cursor string) (any, error) {
	if cursor == "" {
		return nil, nil
	}
	if !isUUID(cursor) {
		return nil, invalid("cursor", "invalid cursor")
	}
	return cursor, nil
}

func isUniqueViolation(err error, constraint string) bool {
	var pgErr *pgconn.PgError
	return errors.As(err, &pgErr) && pgErr.Code == "23505" && pgErr.ConstraintName == constraint
}
