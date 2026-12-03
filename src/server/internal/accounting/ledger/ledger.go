// Package ledger records priced usage and settlements; balances come from ledger_entries alone.
package ledger

import (
	"errors"
	"maps"
	"slices"
	"strings"

	"github.com/jackc/pgx/v5/pgxpool"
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

const MaxPageLimit = 100

// Page is a newest-first page; Cursor is the last id of the previous page. List methods
// return up to Limit+1 items: the extra one only signals a next page (see api.NewPage).
type Page struct {
	Limit  int
	Cursor string
}

func (p Page) validate() error {
	if p.Limit < 1 || p.Limit > MaxPageLimit {
		return invalid("limit", "must be between 1 and 100")
	}
	if p.Cursor != "" && !validID(p.Cursor) {
		return invalid("cursor", "is not a valid cursor")
	}
	return nil
}

type UserRef struct {
	ID          string
	Handle      string
	DisplayName string
}

type Service struct {
	pool *pgxpool.Pool
}

func New(pool *pgxpool.Pool) *Service { return &Service{pool: pool} }

func validID(s string) bool {
	if len(s) != 36 {
		return false
	}
	for i := 0; i < len(s); i++ {
		c := s[i]
		switch i {
		case 8, 13, 18, 23:
			if c != '-' {
				return false
			}
		default:
			if (c < '0' || c > '9') && (c < 'a' || c > 'f') {
				return false
			}
		}
	}
	return true
}

func optionalID(field, id string) error {
	if id != "" && !validID(id) {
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
