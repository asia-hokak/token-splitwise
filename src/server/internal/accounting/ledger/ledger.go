// Package ledger records priced usage and settlements; balances come from ledger_entries alone.
package ledger

import (
	"errors"

	"github.com/jackc/pgx/v5/pgxpool"

	"github.com/asia-hokak/token-splitwise/server/internal/management/api"
)

var (
	// ErrNotFound also covers objects the caller may not see, so existence cannot be probed.
	ErrNotFound  = errors.New("ledger: not found")
	ErrForbidden = errors.New("ledger: forbidden")
	ErrConflict  = errors.New("ledger: conflict")
)

type ValidationError = api.ValidationError

func invalid(field, message string) error {
	return &ValidationError{Fields: map[string]string{field: message}}
}

func conflict(message string) error { return &api.ConflictError{Kind: ErrConflict, Message: message} }

// List methods return up to p.Limit+1 rows for api.NewPage, which turns the extra row into
// next_cursor.
func checkPage(p api.PageParams) error {
	if p.Limit < 1 || p.Limit > 100 {
		return invalid("limit", "must be an integer from 1 to 100")
	}
	if p.Cursor != "" && !isID(p.Cursor) {
		return invalid("cursor", "invalid cursor")
	}
	return nil
}

type Service struct {
	pool *pgxpool.Pool
}

func New(pool *pgxpool.Pool) *Service { return &Service{pool: pool} }

func isID(s string) bool {
	_, ok := api.ParseID(s)
	return ok
}

func optionalID(field, id string) error {
	if id != "" && !isID(id) {
		return invalid(field, "must be a valid id")
	}
	return nil
}

func derefString(s *string) string {
	if s == nil {
		return ""
	}
	return *s
}
