package management

import (
	"context"
	"crypto/rand"
	"encoding/hex"
	"errors"
	"io/fs"
	"log/slog"
	"net/http"
	"net/netip"
	"runtime/debug"
	"strings"
	"time"

	"github.com/jackc/pgx/v5/pgxpool"

	"github.com/asia-hokak/token-splitwise/server/internal/management/api"
)

const maxProxyBodyBytes = 10 << 20

// The server has no ReadTimeout (it would cut off streaming), so a body still arriving after
// this long is cut off instead of holding a connection open.
var bodyReadTimeout = 30 * time.Second

const proxyBodyReadTimeout = 2 * time.Minute // up to 10 MiB

const (
	apiCSP       = "default-src 'none'; frame-ancestors 'none'"
	dashboardCSP = "default-src 'self'; script-src 'self'; style-src 'self'; font-src 'self'; img-src 'self' data:; " +
		"connect-src 'self'; frame-ancestors 'none'; base-uri 'self'; form-action 'self'"
)

type sessionAuthenticator func(ctx context.Context, token string) (userID, sessionID string, err error)

type proxyKeyAuthenticator func(ctx context.Context, key string) (userID string, err error)

type handlerDeps struct {
	allowedOrigins map[string]bool
	hsts           bool
	dashboard      fs.FS
	sessionAuth    sessionAuthenticator
	proxyKeyAuth   proxyKeyAuthenticator
	pool           *pgxpool.Pool
	limiters       map[api.RateLimit]api.Limiter
	trustedProxies []netip.Prefix
}

func (d *handlerDeps) base(next http.Handler) http.Handler {
	return http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		start := time.Now()
		reqID := newRequestID()
		r = r.WithContext(api.WithRequestID(r.Context(), reqID))
		r = api.WithClientIP(r, d.trustedProxies)
		sw := &statusWriter{ResponseWriter: w}
		limitBodyTime(w, r)

		h := sw.Header()
		h.Set("X-Request-Id", reqID)
		h.Set("X-Content-Type-Options", "nosniff")
		h.Set("Referrer-Policy", "strict-origin-when-cross-origin")
		h.Set("X-Frame-Options", "DENY")
		h.Set("Permissions-Policy", "camera=(), microphone=(), geolocation=(), payment=(), usb=()")
		h.Set("Content-Security-Policy", apiCSP)
		h.Set("Cache-Control", "no-store")
		if d.hsts {
			h.Set("Strict-Transport-Security", "max-age=31536000")
		}

		defer func() {
			p := recover()
			// A partly sent response is aborted so it cannot pass for a complete one.
			abort := p == http.ErrAbortHandler || (p != nil && sw.wroteHeader)
			if p != nil && p != http.ErrAbortHandler {
				slog.ErrorContext(r.Context(), "panic", "request_id", reqID, "route", r.Pattern,
					"panic", p, "stack", string(debug.Stack()))
			}
			if p != nil && !abort {
				msg := "internal server error"
				if strings.HasPrefix(r.URL.Path, "/v1/") {
					msg = api.ProxyInternalMessage
				}
				api.Error(sw, http.StatusInternalServerError, "internal", msg)
			}
			// Allow-listed fields only: never query strings, headers, cookies or bodies.
			slog.LogAttrs(r.Context(), slog.LevelInfo, "request",
				slog.String("method", r.Method),
				slog.String("route", r.Pattern), // ServeMux sets it on this same *Request
				slog.Int("status", sw.statusCode()),
				slog.Float64("duration_ms", float64(time.Since(start).Microseconds())/1000),
				slog.String("request_id", reqID))
			if abort {
				panic(http.ErrAbortHandler)
			}
		}()

		if d.cors(sw, r) {
			return
		}
		next.ServeHTTP(sw, r)
	})
}

// net/http clears the deadline itself once the body hits EOF, before its background read, so
// a response streamed after the body is unaffected. A bodiless request is skipped: that
// background read is already running, and a deadline on it would cancel the request.
func limitBodyTime(w http.ResponseWriter, r *http.Request) {
	if r.Body == nil || r.Body == http.NoBody {
		return
	}
	timeout := bodyReadTimeout
	if strings.HasPrefix(r.URL.Path, "/v1/") {
		timeout = proxyBodyReadTimeout
	}
	_ = http.NewResponseController(w).SetReadDeadline(time.Now().Add(timeout))
}

// cors never reflects an unlisted Origin and never sends "*".
func (d *handlerDeps) cors(w http.ResponseWriter, r *http.Request) (handled bool) {
	h := w.Header()
	h.Add("Vary", "Origin")
	origin := r.Header.Get("Origin")
	preflight := r.Method == http.MethodOptions && r.Header.Get("Access-Control-Request-Method") != ""
	if origin != "" && d.allowedOrigins[origin] {
		h.Set("Access-Control-Allow-Origin", origin)
		h.Set("Access-Control-Allow-Credentials", "true")
		h.Set("Access-Control-Expose-Headers", "Retry-After, X-Request-Id, Idempotent-Replayed")
		if preflight {
			h.Set("Access-Control-Allow-Methods", "GET, POST, PUT, PATCH, DELETE")
			h.Set("Access-Control-Allow-Headers", "Content-Type, Authorization, Idempotency-Key, Last-Event-ID")
			h.Set("Access-Control-Max-Age", "600")
		}
	}
	if preflight {
		w.WriteHeader(http.StatusNoContent)
		return true
	}
	return false
}

func (d *handlerDeps) route(rt api.Route) http.Handler {
	var next http.Handler = rt.Handler
	if lim := d.limiters[rt.RateLimit]; lim != nil {
		limited := api.RateLimited
		if rt.Auth == api.ProxyKey {
			limited = api.ProxyRateLimited
		}
		next = withRateLimit(lim, perIP(rt.RateLimit), limited, next)
	}
	// Outside the limit, so a replayed duplicate spends no token and a 429 releases its key.
	if rt.Idempotent {
		next = withIdempotency(d.pool, next)
	}
	bodyLimit := int64(api.MaxBodyBytes)
	if rt.Auth == api.ProxyKey {
		bodyLimit = maxProxyBodyBytes
	}

	return http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		r.Body = http.MaxBytesReader(w, r.Body, bodyLimit)
		r, ok := d.authenticate(w, r, rt.Auth)
		if !ok {
			return
		}
		next.ServeHTTP(w, r)
	})
}

func withRateLimit(lim api.Limiter, byIP bool, limited func(http.ResponseWriter, time.Duration), next http.Handler) http.Handler {
	return http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		key := api.UserID(r.Context())
		if byIP {
			key = api.ClientIP(r)
		}
		if allowed, retryAfter := lim.Allow(key); !allowed {
			limited(w, retryAfter)
			return
		}
		next.ServeHTTP(w, r)
	})
}

func (d *handlerDeps) authenticate(w http.ResponseWriter, r *http.Request, mode api.Auth) (*http.Request, bool) {
	bearer, hasBearer := bearerToken(r)
	origin := r.Header.Get("Origin")

	switch mode {
	case api.Public:
		// Login CSRF: a cross-site form must not reach it. Non-browser clients send no Origin.
		if stateChanging(r.Method) && origin != "" && !d.allowedOrigins[origin] {
			forbidden(w)
			return r, false
		}
		return r, true

	case api.ProxyKey:
		// Cookies are ignored so a browser page can never spend a user's quota.
		if !hasBearer || !strings.HasPrefix(bearer, api.ProxyKeyPrefix) {
			unauthorized(w, mode)
			return r, false
		}
		userID, err := d.proxyKeyAuth(r.Context(), bearer)
		if !authOK(w, r, mode, userID, err) {
			return r, false
		}
		return r.WithContext(api.WithPrincipal(r.Context(), userID, "")), true

	case api.Session:
		token, viaCookie := bearer, false
		if !hasBearer {
			if c, err := r.Cookie(api.SessionCookie); err == nil && c.Value != "" {
				token, viaCookie = c.Value, true
			}
		}
		if token == "" || strings.HasPrefix(token, api.ProxyKeyPrefix) {
			unauthorized(w, mode)
			return r, false
		}
		// CSRF. Bearer requests are exempt: Authorization forces a preflight unlisted origins fail.
		if viaCookie && stateChanging(r.Method) && !d.allowedOrigins[origin] {
			forbidden(w)
			return r, false
		}
		userID, sessionID, err := d.sessionAuth(r.Context(), token)
		if !authOK(w, r, mode, userID, err) {
			return r, false
		}
		return r.WithContext(api.WithPrincipal(r.Context(), userID, sessionID)), true
	}
	api.Internal(w, r, errors.New("route has an unknown auth mode"))
	return r, false
}

func authOK(w http.ResponseWriter, r *http.Request, mode api.Auth, userID string, err error) bool {
	if err == nil && userID == "" {
		err = errors.New("authenticator returned no user")
	}
	switch {
	case errors.Is(err, api.ErrUnauthenticated):
		unauthorized(w, mode)
	case err != nil && mode == api.ProxyKey:
		api.ProxyInternal(w, r, err)
	case err != nil:
		api.Internal(w, r, err)
	}
	return err == nil
}

// present is true for any Authorization header, so a malformed one never falls back to the
// cookie.
func bearerToken(r *http.Request) (token string, present bool) {
	v := r.Header.Get("Authorization")
	if v == "" {
		return "", false
	}
	scheme, tok, ok := strings.Cut(v, " ")
	if !ok || !strings.EqualFold(scheme, "Bearer") || tok == "" || strings.ContainsAny(tok, " \t") {
		return "", true
	}
	return tok, true
}

func stateChanging(method string) bool {
	return method != http.MethodGet && method != http.MethodHead && method != http.MethodOptions
}

func unauthorized(w http.ResponseWriter, mode api.Auth) {
	msg := "missing or invalid credentials"
	if mode == api.ProxyKey {
		msg = "This API key is missing or invalid. Create a new key in the dashboard, set it where your client reads its key, and restart the client."
	}
	api.Error(w, http.StatusUnauthorized, "unauthorized", msg)
}

func forbidden(w http.ResponseWriter) {
	api.Error(w, http.StatusForbidden, "forbidden", "request origin is not allowed")
}

func newRequestID() string {
	b := make([]byte, 16)
	_, _ = rand.Read(b) // never fails
	return hex.EncodeToString(b)
}

// Unwrap and Flush keep streaming (SSE, proxy) working through statusWriter.
type statusWriter struct {
	http.ResponseWriter
	status      int
	wroteHeader bool
}

func (s *statusWriter) WriteHeader(code int) {
	if !s.wroteHeader && code >= 200 {
		s.status, s.wroteHeader = code, true
	}
	s.ResponseWriter.WriteHeader(code)
}

func (s *statusWriter) Write(p []byte) (int, error) {
	if !s.wroteHeader {
		s.status, s.wroteHeader = http.StatusOK, true
	}
	return s.ResponseWriter.Write(p)
}

func (s *statusWriter) Flush() {
	if !s.wroteHeader {
		s.status, s.wroteHeader = http.StatusOK, true
	}
	_ = http.NewResponseController(s.ResponseWriter).Flush()
}

func (s *statusWriter) Unwrap() http.ResponseWriter { return s.ResponseWriter }

func (s *statusWriter) statusCode() int {
	if !s.wroteHeader {
		return http.StatusOK
	}
	return s.status
}
