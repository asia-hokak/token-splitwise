package api

import (
	"net/http"
	"strconv"
)

const (
	defaultPageLimit = 50
	maxPageLimit     = 100
)

// PageParams.Cursor is "" for the first page, else the id of the previous page's last item.
type PageParams struct {
	Limit  int
	Cursor string
}

func ParsePage(w http.ResponseWriter, r *http.Request) (PageParams, bool) {
	q := r.URL.Query()
	p := PageParams{Limit: defaultPageLimit}
	fields := map[string]string{}
	if s := q.Get("limit"); s != "" {
		n, err := strconv.Atoi(s)
		if err != nil || n < 1 || n > maxPageLimit {
			fields["limit"] = "must be an integer from 1 to 100"
		}
		p.Limit = n
	}
	if s := q.Get("cursor"); s != "" {
		id, ok := ParseID(s)
		if !ok {
			fields["cursor"] = "invalid cursor"
		}
		p.Cursor = id
	}
	if len(fields) > 0 {
		Validation(w, fields)
		return PageParams{}, false
	}
	return p, true
}

// CursorArg returns cursor as a SQL argument, nil for the first page.
func CursorArg(cursor string) (any, error) {
	if cursor == "" {
		return nil, nil
	}
	if _, ok := ParseID(cursor); !ok {
		return nil, &ValidationError{Fields: map[string]string{"cursor": "invalid cursor"}}
	}
	return cursor, nil
}

type Page[T any] struct {
	Items      []T     `json:"items"`
	NextCursor *string `json:"next_cursor"`
}

// NewPage expects rows fetched with LIMIT limit+1; the extra row signals a next page.
// Items is never nil, so it encodes as [] rather than null.
func NewPage[T any](rows []T, limit int, cursorOf func(T) string) Page[T] {
	if len(rows) > limit {
		rows = rows[:limit]
		next := cursorOf(rows[len(rows)-1])
		return Page[T]{Items: rows, NextCursor: &next}
	}
	if rows == nil {
		rows = []T{}
	}
	return Page[T]{Items: rows}
}

func WritePage[S, J any](w http.ResponseWriter, p PageParams, rows []S, of func(S) J, cursor func(J) string) {
	out := make([]J, len(rows))
	for i, row := range rows {
		out[i] = of(row)
	}
	WriteJSON(w, http.StatusOK, NewPage(out, p.Limit, cursor))
}
