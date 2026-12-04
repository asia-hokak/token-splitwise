// Package api is the HTTP kit shared by handlers. Package management applies the
// cross-cutting policy declared in Route fields; a handler adds only limits no Route field
// expresses.
package api

import (
	"context"
	"errors"
	"net/http"
	"strings"
)

type Auth int

const (
	Public   Auth = iota
	Session       // bearer session token or __Host-ts_session cookie; never a tsk_ key
	ProxyKey      // bearer tsk_ key only; cookies are ignored
)

type RateLimit int

const (
	NoLimit       RateLimit = iota
	RegisterLimit           // per client IP, as is LoginIPLimit; the others are per user
	LoginIPLimit
	FriendRequestLimit
	ShareRequestLimit
	ShareLimit
	SettlementLimit
	ProxyLimit
	ProviderLimit
)

// Route.Pattern is a ServeMux pattern on the contract path, e.g. "POST /shares/{shareId}".
// Management serves it under /api, except /v1/... and /healthz, which stay at the root.
type Route struct {
	Pattern    string
	Auth       Auth
	RateLimit  RateLimit
	Idempotent bool // requires Session or ProxyKey: keys are stored per user
	Handler    http.HandlerFunc
}

// __Host- makes the browser refuse a Domain attribute and require Path=/, so a sibling
// subdomain cannot plant a session cookie the server would read first.
const SessionCookie = "__Host-ts_session"

const ProxyKeyPrefix = "tsk_"

// ErrUnauthenticated is the authenticators' error for any bad credential (401); any other
// error becomes a 500.
var ErrUnauthenticated = errors.New("unauthenticated")

type ctxKey int

const (
	userIDKey ctxKey = iota
	sessionIDKey
	requestIDKey
)

func WithPrincipal(ctx context.Context, userID, sessionID string) context.Context {
	ctx = context.WithValue(ctx, userIDKey, userID)
	return context.WithValue(ctx, sessionIDKey, sessionID)
}

func UserID(ctx context.Context) string {
	s, _ := ctx.Value(userIDKey).(string)
	return s
}

func SessionID(ctx context.Context) string {
	s, _ := ctx.Value(sessionIDKey).(string)
	return s
}

func WithRequestID(ctx context.Context, id string) context.Context {
	return context.WithValue(ctx, requestIDKey, id)
}

func RequestID(ctx context.Context) string {
	s, _ := ctx.Value(requestIDKey).(string)
	return s
}

// ValidID reports whether s matches the contract's Id pattern. Our own ids are UUIDs, so a
// valid Id may still not be ours: ParseID decides that.
func ValidID(s string) bool {
	if len(s) < 1 || len(s) > 64 {
		return false
	}
	for i := 0; i < len(s); i++ {
		c := s[i]
		if !('0' <= c && c <= '9' || 'a' <= c && c <= 'z' || 'A' <= c && c <= 'Z' || c == '_' || c == '-') {
			return false
		}
	}
	return true
}

// BidiControlMessage is the field message when HasBidiControl refuses free text.
const BidiControlMessage = "must not contain bidirectional control characters"

// HasBidiControl reports whether s holds an embedding, override or isolate control
// (U+202A-U+202E, U+2066-U+2069): in text shown to other users, one can make it display
// in an order other than the one it was written in.
func HasBidiControl(s string) bool {
	return strings.IndexFunc(s, func(r rune) bool {
		return '\u202a' <= r && r <= '\u202e' || '\u2066' <= r && r <= '\u2069'
	}) >= 0
}

// ParseID accepts only the hyphenated UUID form and returns it lowercased, so a malformed
// id never reaches SQL.
func ParseID(s string) (string, bool) {
	if len(s) != 36 {
		return "", false
	}
	for i := 0; i < len(s); i++ {
		c := s[i]
		switch i {
		case 8, 13, 18, 23:
			if c != '-' {
				return "", false
			}
		default:
			if !('0' <= c && c <= '9' || 'a' <= c && c <= 'f' || 'A' <= c && c <= 'F') {
				return "", false
			}
		}
	}
	return strings.ToLower(s), true
}
