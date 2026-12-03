// Package ledger records priced usage and settlements; balances come from ledger_entries alone.
package ledger

import (
	"errors"
	"maps"
	"slices"
	"strings"

	"github.com/jackc/pgx/v5/pgxpool"

	"github.com/asia-hokak/token-splitwise/server/internal/management/api"
)

var (
	// ErrNotFound also covers objects the caller may not see, so existence cannot be probed.
	ErrNotFound  = errors.New("ledger: not found")
	ErrForbidden = errors.New("ledger: forbidden")
	ErrConflict  = errors.New("ledger: conflict")
)

type ValidationError struct {
	Fields map[string]string
}

func (e *ValidationError) Error() string {
	var b strings.Builder
	b.WriteString("ledger: invalid input")
	for _, k := range slices.Sorted(maps.Keys(e.Fields)) {
		b.WriteString("; " + k + ": " + e.Fields[k])
	}
	return b.String()
}

func invalid(field, message string) error {
	return &ValidationError{Fields: map[string]string{field: message}}
}

// conflictError is ErrConflict with a message the handler shows the caller as is.
type conflictError struct{ message string }

func (e *conflictError) Error() string        { return "ledger: conflict: " + e.message }
func (e *conflictError) Is(target error) bool { return target == ErrConflict }

func conflict(message string) error { return &conflictError{message} }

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
