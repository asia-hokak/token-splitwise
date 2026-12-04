package resource

import (
	"context"
	"errors"
	"fmt"
	"sync"
	"time"

	"github.com/jackc/pgx/v5/pgxpool"

	"github.com/asia-hokak/token-splitwise/server/internal/accounting"
	"github.com/asia-hokak/token-splitwise/server/internal/management/api"
	"github.com/asia-hokak/token-splitwise/server/internal/storage"
)

var (
	// ErrNotFound also covers objects the caller may not see: the two must stay indistinguishable.
	ErrNotFound  = errors.New("resource: not found")
	errForbidden = errors.New("resource: forbidden")
	errConflict  = errors.New("resource: conflict")

	ErrSharePaused           = errors.New("resource: share is paused")
	ErrShareRevoked          = errors.New("resource: share is revoked")
	ErrShareExpired          = errors.New("resource: share has expired")
	ErrShareScheduled        = errors.New("resource: share has not started")
	ErrShareRequiresApproval = errors.New("resource: share requires an approved request")
	ErrModelNotAllowed       = errors.New("resource: model is not allowed")
	ErrLimitExhausted        = errors.New("resource: share limit exhausted")
	ErrLimitCannotCover      = fmt.Errorf("%w: cannot cover this request", ErrLimitExhausted)
	ErrPricingUnavailable    = errors.New("resource: no price for this model on a USD-capped share")
	ErrCredentialUnavailable = errors.New("resource: the provider's credential cannot be decrypted")
	ErrCredentialExpired     = errors.New("resource: the provider's credential has expired")
)

// ShareScheduledError is ErrShareScheduled with the time the share starts.
type ShareScheduledError struct{ StartsAt time.Time }

func (e *ShareScheduledError) Error() string { return ErrShareScheduled.Error() }
func (e *ShareScheduledError) Unwrap() error { return ErrShareScheduled }

type validationError = api.ValidationError

type fieldErrors map[string]string

func (f fieldErrors) add(field, message string) {
	if _, ok := f[field]; !ok {
		f[field] = message
	}
}

func (f fieldErrors) err() error {
	if len(f) == 0 {
		return nil
	}
	return &validationError{Fields: f}
}

func conflict(message string) error { return &api.ConflictError{Kind: errConflict, Message: message} }

// Service methods take an authenticated user id and scope every query by it.
type Service struct {
	pool   *pgxpool.Pool
	sealer *Sealer
	guard  *Guard
	now    func() time.Time

	capabilities func(kind, model string) (accounting.ModelCapabilities, bool)

	// unreadable holds providers whose stored credential the current key cannot open, so listing
	// them never decrypts. Filled by CheckCredentials and failed admissions.
	unreadableMu sync.Mutex
	unreadable   map[string]bool

	// OnSharesStopped runs after the commit that revoked or expired shares, with each share's
	// admission error (ErrShareRevoked or ErrShareExpired); pausing does not call it.
	// Revocations through the auth.ShareRevoker methods commit in the caller's transaction, so they
	// reach the proxy through StoppedGrants instead. Set it before the service is used.
	OnSharesStopped func(stopped map[string]error)
}

func New(pool *pgxpool.Pool, sealer *Sealer, guard *Guard) *Service {
	if pool == nil || sealer == nil || guard == nil {
		panic("resource.New: pool, sealer and guard are required")
	}
	return &Service{pool: pool, sealer: sealer, guard: guard, now: time.Now,
		capabilities: accounting.KnownCapabilities, unreadable: map[string]bool{}}
}

// Truncated to PostgreSQL's precision so stored and in-memory times compare equal.
func (s *Service) clock() time.Time { return s.now().UTC().Truncate(time.Microsecond) }

func (s *Service) sharesStopped(ids []string, reason error) {
	if len(ids) == 0 || s.OnSharesStopped == nil {
		return
	}
	stopped := make(map[string]error, len(ids))
	for _, id := range ids {
		stopped[id] = reason
	}
	s.OnSharesStopped(stopped)
}

// isID backs up handler validation: a malformed id must be a 404, not a SQL error.
func isID(s string) bool {
	_, ok := api.ParseID(s)
	return ok
}

func areFriends(ctx context.Context, q storage.Querier, a, b string) (bool, error) {
	var ok bool
	err := q.QueryRow(ctx, `SELECT EXISTS (SELECT 1 FROM friendships
		WHERE user_a = least($1::uuid, $2::uuid) AND user_b = greatest($1::uuid, $2::uuid))`, a, b).Scan(&ok)
	if err != nil {
		return false, fmt.Errorf("resource: check friendship: %w", err)
	}
	return ok, nil
}

func isMember(ctx context.Context, q storage.Querier, groupID, userID string) (bool, error) {
	var ok bool
	err := q.QueryRow(ctx, `SELECT EXISTS (SELECT 1 FROM group_members WHERE group_id = $1 AND user_id = $2)`,
		groupID, userID).Scan(&ok)
	if err != nil {
		return false, fmt.Errorf("resource: check membership: %w", err)
	}
	return ok, nil
}
