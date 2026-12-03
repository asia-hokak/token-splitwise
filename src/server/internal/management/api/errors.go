package api

import (
	"errors"
	"maps"
	"net/http"
	"slices"
	"strings"
)

// ValidationError maps contract field names to client-safe messages.
type ValidationError struct {
	Fields map[string]string
}

func (e *ValidationError) Error() string {
	return "invalid " + strings.Join(slices.Sorted(maps.Keys(e.Fields)), ", ")
}

// ConflictError is a 409 whose Message the client sees as is. Kind is the owning package's
// conflict sentinel, which errors.Is matches. Error() omits Message, which may hold a
// user-chosen name, so it never reaches the internal-error log.
type ConflictError struct {
	Kind    error
	Message string
}

func (e *ConflictError) Error() string        { return e.Kind.Error() }
func (e *ConflictError) Is(target error) bool { return target == e.Kind }

// ServiceError writes the answers services share: 400 for a *ValidationError, 404 for
// notFound, 409 for conflict, else 500. A handler checks its own sentinels first.
func ServiceError(w http.ResponseWriter, r *http.Request, err, notFound, conflict error) {
	var ve *ValidationError
	var ce *ConflictError
	switch {
	case errors.As(err, &ve):
		Validation(w, ve.Fields)
	case errors.Is(err, notFound):
		NotFound(w)
	case errors.As(err, &ce) && ce.Kind == conflict:
		Error(w, http.StatusConflict, "conflict", ce.Message)
	case errors.Is(err, conflict):
		Error(w, http.StatusConflict, "conflict", ConflictMessage)
	default:
		Internal(w, r, err)
	}
}
