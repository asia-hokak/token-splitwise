package management

import (
	"bufio"
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"net"
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"
	"time"

	"github.com/asia-hokak/token-splitwise/server/internal/management/api"
)

const (
	listedOrigin   = "https://app.example"
	unlistedOrigin = "https://evil.example"
	sessionToken   = "tss_valid-session"
	proxyKey       = "tsk_valid-key"
	testUser       = "0190c4b2-7a3e-7cde-8f00-000000000001"
	testSession    = "0190c4b2-7a3e-7cde-8f00-0000000000aa"
)

func testDeps() *handlerDeps {
	d := &handlerDeps{
		allowedOrigins: map[string]bool{listedOrigin: true},
		limiters:       defaultLimiters(),
		sessionAuth: func(_ context.Context, token string) (string, string, error) {
			switch token {
			case sessionToken:
				return testUser, testSession, nil
			case "tss_db-down":
				return "", "", errors.New("connection refused")
			}
			return "", "", api.ErrUnauthenticated
		},
		proxyKeyAuth: func(_ context.Context, key string) (string, error) {
			if key == proxyKey {
				return testUser, nil
			}
			return "", api.ErrUnauthenticated
		},
	}
	return d
}

func whoami(w http.ResponseWriter, r *http.Request) {
	api.WriteJSON(w, http.StatusOK, map[string]string{
		"user": api.UserID(r.Context()), "session": api.SessionID(r.Context()),
	})
}

func testRoutes() []api.Route {
	return []api.Route{
		healthRoute,
		{Pattern: "GET /me", Auth: api.Session, Handler: whoami},
		{Pattern: "POST /groups", Auth: api.Session, Handler: whoami},
		{Pattern: "POST /auth/login", Auth: api.Public, Handler: whoami},
		{Pattern: "POST /v1/chat/completions", Auth: api.ProxyKey, Handler: whoami},
		{Pattern: "GET /panic", Auth: api.Public, Handler: func(http.ResponseWriter, *http.Request) { panic("boom") }},
	}
}

func newTestHandler(t *testing.T, d *handlerDeps, routes []api.Route) http.Handler {
	t.Helper()
	h, err := newHandler(d, routes)
	if err != nil {
		t.Fatal(err)
	}
	return h
}

type reqOpt func(*http.Request)

func withHeader(k, v string) reqOpt { return func(r *http.Request) { r.Header.Set(k, v) } }
func withCookie(v string) reqOpt {
	return func(r *http.Request) { r.AddCookie(&http.Cookie{Name: api.SessionCookie, Value: v}) }
}

func do(h http.Handler, method, target string, opts ...reqOpt) *httptest.ResponseRecorder {
	req := httptest.NewRequest(method, target, nil)
	for _, o := range opts {
		o(req)
	}
	rec := httptest.NewRecorder()
	h.ServeHTTP(rec, req)
	return rec
}

func errorCode(t *testing.T, rec *httptest.ResponseRecorder) string {
	t.Helper()
	var body struct {
		Error struct{ Code string } `json:"error"`
	}
	if err := json.Unmarshal(rec.Body.Bytes(), &body); err != nil {
		t.Fatalf("not a JSON error envelope: %s", rec.Body)
	}
	return body.Error.Code
}

func TestHealthzAndSecurityHeaders(t *testing.T) {
	d := testDeps()
	d.hsts = true
	rec := do(newTestHandler(t, d, testRoutes()), "GET", "/healthz")
	if rec.Code != 200 || strings.TrimSpace(rec.Body.String()) != `{"status":"ok"}` {
		t.Fatalf("healthz = %d %s", rec.Code, rec.Body)
	}
	want := map[string]string{
		"Content-Type":              "application/json",
		"X-Content-Type-Options":    "nosniff",
		"Referrer-Policy":           "strict-origin-when-cross-origin",
		"X-Frame-Options":           "DENY",
		"Content-Security-Policy":   "default-src 'none'; frame-ancestors 'none'",
		"Cache-Control":             "no-store",
		"Strict-Transport-Security": "max-age=31536000",
		"Permissions-Policy":        "camera=(), microphone=(), geolocation=(), payment=(), usb=()",
	}
	for k, v := range want {
		if got := rec.Header().Get(k); got != v {
			t.Errorf("%s = %q, want %q", k, got, v)
		}
	}
	if len(rec.Header().Get("X-Request-Id")) != 32 {
		t.Errorf("X-Request-Id = %q", rec.Header().Get("X-Request-Id"))
	}
	if rec := do(newTestHandler(t, testDeps(), testRoutes()), "GET", "/healthz"); rec.Header().Get("Strict-Transport-Security") != "" {
		t.Error("HSTS sent over plain HTTP")
	}
	dash := newTestHandler(t, newDashboard(t), testRoutes())
	for _, tt := range []struct{ method, path string }{
		{"GET", "/"}, {"GET", "/api/me"}, {"POST", "/v1/chat/completions"}, {"GET", "/api/nope"}, {"GET", "/panic"},
	} {
		if got := do(dash, tt.method, tt.path).Header().Get("Permissions-Policy"); got != want["Permissions-Policy"] {
			t.Errorf("%s %s Permissions-Policy = %q", tt.method, tt.path, got)
		}
	}
}

func TestRequestIDIsServerGenerated(t *testing.T) {
	rec := do(newTestHandler(t, testDeps(), testRoutes()), "GET", "/healthz", withHeader("X-Request-Id", "client-chosen"))
	if rec.Header().Get("X-Request-Id") == "client-chosen" {
		t.Fatal("client-supplied request id was trusted")
	}
}

func TestUnknownPathAndMethod(t *testing.T) {
	h := newTestHandler(t, testDeps(), testRoutes())
	tests := []struct {
		method, path string
		status       int
		code, allow  string
	}{
		{"GET", "/api/groups/unknown", 404, "not_found", ""},
		{"GET", "/me", 404, "not_found", ""},
		{"GET", "/api/healthz", 404, "not_found", ""},
		{"POST", "/api/v1/chat/completions", 404, "not_found", ""},
		{"GET", "/nothing-here", 404, "not_found", ""},
		{"DELETE", "/api/me", 405, "method_not_allowed", "GET, HEAD"},
		{"GET", "/api/auth/login", 405, "method_not_allowed", "POST"},
	}
	for _, tt := range tests {
		rec := do(h, tt.method, tt.path)
		if rec.Code != tt.status || errorCode(t, rec) != tt.code || rec.Header().Get("Allow") != tt.allow {
			t.Errorf("%s %s = %d %s Allow=%q", tt.method, tt.path, rec.Code, rec.Body, rec.Header().Get("Allow"))
		}
	}
}

func TestPanicIsRecovered(t *testing.T) {
	rec := do(newTestHandler(t, testDeps(), testRoutes()), "GET", "/api/panic")
	if rec.Code != 500 || errorCode(t, rec) != "internal" || strings.Contains(rec.Body.String(), "boom") {
		t.Fatalf("panic response = %d %s", rec.Code, rec.Body)
	}
}

func TestCORS(t *testing.T) {
	h := newTestHandler(t, testDeps(), testRoutes())

	listed := do(h, "GET", "/healthz", withHeader("Origin", listedOrigin))
	if listed.Header().Get("Access-Control-Allow-Origin") != listedOrigin ||
		listed.Header().Get("Access-Control-Allow-Credentials") != "true" ||
		listed.Header().Get("Vary") != "Origin" {
		t.Errorf("listed origin headers = %v", listed.Header())
	}

	unlisted := do(h, "GET", "/healthz", withHeader("Origin", unlistedOrigin))
	if unlisted.Header().Get("Access-Control-Allow-Origin") != "" || unlisted.Header().Get("Access-Control-Allow-Credentials") != "" {
		t.Errorf("unlisted origin got CORS headers: %v", unlisted.Header())
	}

	pre := do(h, "OPTIONS", "/api/groups", withHeader("Origin", listedOrigin),
		withHeader("Access-Control-Request-Method", "POST"),
		withHeader("Access-Control-Request-Headers", "content-type, idempotency-key"))
	if pre.Code != 204 || pre.Header().Get("Access-Control-Allow-Origin") != listedOrigin ||
		!strings.Contains(pre.Header().Get("Access-Control-Allow-Methods"), "POST") ||
		pre.Header().Get("Access-Control-Allow-Headers") != "Content-Type, Authorization, Idempotency-Key, Last-Event-ID" {
		t.Errorf("preflight = %d %v", pre.Code, pre.Header())
	}

	badPre := do(h, "OPTIONS", "/api/groups", withHeader("Origin", unlistedOrigin), withHeader("Access-Control-Request-Method", "POST"))
	if badPre.Header().Get("Access-Control-Allow-Origin") != "" || badPre.Header().Get("Access-Control-Allow-Methods") != "" {
		t.Errorf("unlisted preflight allowed: %v", badPre.Header())
	}

	for _, rec := range []*httptest.ResponseRecorder{listed, unlisted, pre, badPre} {
		if rec.Header().Get("Access-Control-Allow-Origin") == "*" {
			t.Fatal("wildcard origin sent")
		}
	}
}

func TestOriginCheck(t *testing.T) {
	h := newTestHandler(t, testDeps(), testRoutes())
	bearer := withHeader("Authorization", "Bearer "+sessionToken)
	tests := []struct {
		name   string
		method string
		path   string
		opts   []reqOpt
		status int
	}{
		{"cookie POST without Origin", "POST", "/api/groups", []reqOpt{withCookie(sessionToken)}, 403},
		{"cookie POST unlisted Origin", "POST", "/api/groups", []reqOpt{withCookie(sessionToken), withHeader("Origin", unlistedOrigin)}, 403},
		{"cookie POST null Origin", "POST", "/api/groups", []reqOpt{withCookie(sessionToken), withHeader("Origin", "null")}, 403},
		{"cookie POST listed Origin", "POST", "/api/groups", []reqOpt{withCookie(sessionToken), withHeader("Origin", listedOrigin)}, 200},
		{"cookie GET without Origin", "GET", "/api/me", []reqOpt{withCookie(sessionToken)}, 200},
		{"bearer POST without Origin", "POST", "/api/groups", []reqOpt{bearer}, 200},
		{"bearer POST unlisted Origin", "POST", "/api/groups", []reqOpt{bearer, withHeader("Origin", unlistedOrigin)}, 200},
		{"public POST unlisted Origin", "POST", "/api/auth/login", []reqOpt{withHeader("Origin", unlistedOrigin)}, 403},
		{"public POST listed Origin", "POST", "/api/auth/login", []reqOpt{withHeader("Origin", listedOrigin)}, 200},
		{"public POST no Origin", "POST", "/api/auth/login", nil, 200},
	}
	for _, tt := range tests {
		rec := do(h, tt.method, tt.path, tt.opts...)
		if rec.Code != tt.status {
			t.Errorf("%s: status %d, want %d (%s)", tt.name, rec.Code, tt.status, rec.Body)
		}
		if tt.status == 403 && errorCode(t, rec) != "forbidden" {
			t.Errorf("%s: code %s", tt.name, errorCode(t, rec))
		}
	}
}

func TestAuthDispatch(t *testing.T) {
	h := newTestHandler(t, testDeps(), testRoutes())
	bearer := func(tok string) reqOpt { return withHeader("Authorization", "Bearer "+tok) }
	tests := []struct {
		name        string
		method      string
		path        string
		opts        []reqOpt
		status      int
		wantSession string
	}{
		{"session bearer", "GET", "/api/me", []reqOpt{bearer(sessionToken)}, 200, testSession},
		{"session cookie", "GET", "/api/me", []reqOpt{withCookie(sessionToken)}, 200, testSession},
		{"lowercase scheme", "GET", "/api/me", []reqOpt{withHeader("Authorization", "bearer "+sessionToken)}, 200, testSession},
		{"no credentials", "GET", "/api/me", nil, 401, ""},
		{"wrong session", "GET", "/api/me", []reqOpt{bearer("tss_wrong")}, 401, ""},
		{"proxy key on session route", "GET", "/api/me", []reqOpt{bearer(proxyKey)}, 401, ""},
		{"proxy key in cookie on session route", "GET", "/api/me", []reqOpt{withCookie(proxyKey)}, 401, ""},
		{"basic auth", "GET", "/api/me", []reqOpt{withHeader("Authorization", "Basic dTpw")}, 401, ""},
		{"malformed bearer does not fall back to cookie", "GET", "/api/me", []reqOpt{withHeader("Authorization", "Bearer"), withCookie(sessionToken)}, 401, ""},
		{"authenticator failure is 500", "GET", "/api/me", []reqOpt{bearer("tss_db-down")}, 500, ""},
		{"proxy key", "POST", "/v1/chat/completions", []reqOpt{bearer(proxyKey)}, 200, ""},
		{"session on proxy route", "POST", "/v1/chat/completions", []reqOpt{bearer(sessionToken)}, 401, ""},
		{"cookie on proxy route ignored", "POST", "/v1/chat/completions", []reqOpt{withCookie(proxyKey)}, 401, ""},
		{"wrong proxy key", "POST", "/v1/chat/completions", []reqOpt{bearer("tsk_wrong")}, 401, ""},
	}
	for _, tt := range tests {
		rec := do(h, tt.method, tt.path, tt.opts...)
		if rec.Code != tt.status {
			t.Errorf("%s: status %d, want %d (%s)", tt.name, rec.Code, tt.status, rec.Body)
			continue
		}
		if tt.status == 401 && errorCode(t, rec) != "unauthorized" {
			t.Errorf("%s: code %s", tt.name, errorCode(t, rec))
		}
		if tt.status == 500 && strings.Contains(rec.Body.String(), "refused") {
			t.Errorf("%s: internal error leaked: %s", tt.name, rec.Body)
		}
		if tt.status == 200 {
			var who map[string]string
			_ = json.Unmarshal(rec.Body.Bytes(), &who)
			if who["user"] != testUser || who["session"] != tt.wantSession {
				t.Errorf("%s: principal = %v", tt.name, who)
			}
		}
	}
}

func TestBodyLimitByRoute(t *testing.T) {
	var sizes []int
	read := func(w http.ResponseWriter, r *http.Request) {
		b, err := io.ReadAll(r.Body)
		if err != nil {
			api.Error(w, 400, "validation_failed", "too large")
			return
		}
		sizes = append(sizes, len(b))
	}
	h := newTestHandler(t, testDeps(), []api.Route{
		{Pattern: "POST /groups", Auth: api.Session, Handler: read},
		{Pattern: "POST /v1/chat/completions", Auth: api.ProxyKey, Handler: read},
	})
	post := func(path, auth string, n int) int {
		req := httptest.NewRequest("POST", path, strings.NewReader(strings.Repeat("a", n)))
		req.Header.Set("Authorization", "Bearer "+auth)
		rec := httptest.NewRecorder()
		h.ServeHTTP(rec, req)
		return rec.Code
	}
	if post("/api/groups", sessionToken, 1<<20+1) != 400 || post("/api/groups", sessionToken, 1<<20) != 200 {
		t.Error("management body limit is not 1 MiB")
	}
	if post("/v1/chat/completions", proxyKey, 2<<20) != 200 || post("/v1/chat/completions", proxyKey, 10<<20+1) != 400 {
		t.Error("proxy body limit is not 10 MiB")
	}
}

func TestRouteValidation(t *testing.T) {
	noop := func(http.ResponseWriter, *http.Request) {}
	bad := []api.Route{
		{Pattern: "/groups", Auth: api.Public, Handler: noop},
		{Pattern: "GET /", Auth: api.Public, Handler: noop},
		{Pattern: "GET /groups", Auth: api.Public},
		{Pattern: "POST /groups", Auth: api.Public, Idempotent: true, Handler: noop},
		{Pattern: "POST /groups", Auth: api.Public, RateLimit: api.FriendRequestLimit, Handler: noop},
		{Pattern: "POST /groups", Auth: api.Session, Idempotent: true, Handler: noop}, // testDeps has no pool
	}
	for _, rt := range bad {
		if _, err := newHandler(testDeps(), []api.Route{rt}); err == nil {
			t.Errorf("route %+v accepted", rt)
		}
	}
	noAuth := testDeps()
	noAuth.sessionAuth = nil
	if _, err := newHandler(noAuth, []api.Route{{Pattern: "GET /me", Auth: api.Session, Handler: noop}}); err == nil {
		t.Error("session route accepted without an authenticator")
	}
}

func TestAuthBeforeBodyValidation(t *testing.T) {
	decode := func(w http.ResponseWriter, r *http.Request) {
		var body struct{ Name string }
		if api.Decode(w, r, &body) {
			w.WriteHeader(http.StatusCreated)
		}
	}
	h := newTestHandler(t, testDeps(), []api.Route{{Pattern: "POST /groups", Auth: api.Session, Handler: decode}})
	post := func(contentType, body string, opts ...reqOpt) *httptest.ResponseRecorder {
		req := httptest.NewRequest("POST", "/api/groups", strings.NewReader(body))
		req.Header.Set("Content-Type", contentType)
		for _, o := range opts {
			o(req)
		}
		rec := httptest.NewRecorder()
		h.ServeHTTP(rec, req)
		return rec
	}
	bearer := withHeader("Authorization", "Bearer "+sessionToken)
	tests := []struct {
		name, contentType, body string
		opts                    []reqOpt
		status                  int
		code                    string
	}{
		{"no credentials, invalid body", "text/plain", "{", nil, 401, "unauthorized"},
		{"wrong session, unknown field", "application/json", `{"admin":true}`, []reqOpt{withHeader("Authorization", "Bearer tss_wrong")}, 401, "unauthorized"},
		{"valid JSON as text/plain", "text/plain", `{"name":"a"}`, []reqOpt{bearer}, 400, "validation_failed"},
		{"valid JSON", "application/json", `{"name":"a"}`, []reqOpt{bearer}, 201, ""},
	}
	for _, tt := range tests {
		rec := post(tt.contentType, tt.body, tt.opts...)
		if rec.Code != tt.status || (tt.code != "" && errorCode(t, rec) != tt.code) {
			t.Errorf("%s: %d %s", tt.name, rec.Code, rec.Body)
		}
	}
}

func shortBodyTimeout(t *testing.T, d time.Duration) {
	old := bodyReadTimeout
	bodyReadTimeout = d
	t.Cleanup(func() { bodyReadTimeout = old })
}

func TestSlowBodyIsCutOff(t *testing.T) {
	shortBodyTimeout(t, 200*time.Millisecond)
	decode := func(w http.ResponseWriter, r *http.Request) {
		var body struct{ Handle string }
		if api.Decode(w, r, &body) {
			w.WriteHeader(http.StatusOK)
		}
	}
	srv := httptest.NewServer(newTestHandler(t, testDeps(), []api.Route{
		{Pattern: "POST /auth/login", Auth: api.Public, Handler: decode},
	}))
	defer srv.Close()

	conn, err := net.Dial("tcp", srv.Listener.Addr().String())
	if err != nil {
		t.Fatal(err)
	}
	defer conn.Close()
	start := time.Now()
	fmt.Fprint(conn, "POST /api/auth/login HTTP/1.1\r\nHost: x\r\nContent-Type: application/json\r\nContent-Length: 1048576\r\n\r\n{")
	go func() {
		// Each byte arrives well inside the timeout: only an absolute deadline stops this.
		for range 100 {
			time.Sleep(50 * time.Millisecond)
			if _, err := conn.Write([]byte(" ")); err != nil {
				return
			}
		}
	}()
	_ = conn.SetReadDeadline(time.Now().Add(4 * time.Second))
	resp, err := http.ReadResponse(bufio.NewReader(conn), nil)
	if err != nil {
		t.Fatalf("no response before the client gave up: %v", err)
	}
	resp.Body.Close()
	if elapsed := time.Since(start); elapsed > 2*time.Second || resp.StatusCode != http.StatusBadRequest {
		t.Fatalf("status %d after %v, want 400 soon after the 200ms deadline", resp.StatusCode, elapsed)
	}
}

func TestBodyDeadlineSparesStreams(t *testing.T) {
	shortBodyTimeout(t, 100*time.Millisecond)
	stream := func(w http.ResponseWriter, r *http.Request) {
		if _, err := io.ReadAll(r.Body); err != nil {
			api.Error(w, http.StatusBadRequest, "validation_failed", "body")
			return
		}
		w.WriteHeader(http.StatusOK)
		_ = http.NewResponseController(w).Flush()
		select {
		case <-time.After(5 * bodyReadTimeout):
			fmt.Fprint(w, "survived")
		case <-r.Context().Done():
		}
	}
	srv := httptest.NewServer(newTestHandler(t, testDeps(), []api.Route{
		{Pattern: "GET /stream", Auth: api.Public, Handler: stream},
		{Pattern: "POST /stream", Auth: api.Public, Handler: stream},
	}))
	defer srv.Close()

	for _, body := range []string{"", `{"model":"m"}`} {
		method := http.MethodGet
		if body != "" {
			method = http.MethodPost
		}
		req, _ := http.NewRequest(method, srv.URL+"/api/stream", strings.NewReader(body))
		resp, err := srv.Client().Do(req)
		if err != nil {
			t.Fatal(err)
		}
		got, _ := io.ReadAll(resp.Body)
		resp.Body.Close()
		if string(got) != "survived" {
			t.Errorf("%s stream was cut off by the body deadline: %d %q", method, resp.StatusCode, got)
		}
	}
}

const (
	v1Unauthorized = "This API key is missing or invalid. Create a new key in the dashboard, set it where your client reads its key, and restart the client."
	v1RateLimited  = "Too many requests from your account; wait a moment and try again."
	v1Internal     = "The server hit an unexpected error; try again."
)

func assertError(t *testing.T, name string, rec *httptest.ResponseRecorder, status int, code, message string) {
	t.Helper()
	var body struct {
		Error struct{ Code, Message string } `json:"error"`
	}
	_ = json.Unmarshal(rec.Body.Bytes(), &body)
	if rec.Code != status || body.Error.Code != code || body.Error.Message != message {
		t.Errorf("%s = %d %s, want %d %s %q", name, rec.Code, rec.Body, status, code, message)
	}
	if got := rec.Header().Get("x-should-retry"); got != "" {
		t.Errorf("%s: x-should-retry %q", name, got)
	}
}

func TestUnauthorizedWordingByRoute(t *testing.T) {
	h := newTestHandler(t, testDeps(), testRoutes())
	assertError(t, "no key", do(h, "POST", "/v1/chat/completions"), 401, "unauthorized", v1Unauthorized)
	assertError(t, "wrong key", do(h, "POST", "/v1/chat/completions", withHeader("Authorization", "Bearer tsk_wrong")),
		401, "unauthorized", v1Unauthorized)
	assertError(t, "management", do(h, "GET", "/api/me"), 401, "unauthorized", "missing or invalid credentials")
}

func TestRateLimitedWordingByRoute(t *testing.T) {
	d := testDeps()
	d.limiters[api.ProxyLimit] = api.NewLimiter(1, time.Minute)
	d.limiters[api.ShareLimit] = api.NewLimiter(1, time.Minute)
	h := newTestHandler(t, d, []api.Route{
		{Pattern: "POST /v1/chat/completions", Auth: api.ProxyKey, RateLimit: api.ProxyLimit, Handler: whoami},
		{Pattern: "POST /shares", Auth: api.Session, RateLimit: api.ShareLimit, Handler: whoami},
	})
	for _, tt := range []struct{ path, token, message string }{
		{"/v1/chat/completions", proxyKey, v1RateLimited},
		{"/api/shares", sessionToken, "too many requests; retry later"},
	} {
		do(h, "POST", tt.path, withHeader("Authorization", "Bearer "+tt.token))
		rec := do(h, "POST", tt.path, withHeader("Authorization", "Bearer "+tt.token))
		assertError(t, tt.path, rec, 429, "rate_limited", tt.message)
		if rec.Header().Get("Retry-After") != "60" {
			t.Errorf("%s: Retry-After %q", tt.path, rec.Header().Get("Retry-After"))
		}
	}
}

func TestInternalWordingByRoute(t *testing.T) {
	d := testDeps()
	d.proxyKeyAuth = func(_ context.Context, key string) (string, error) {
		if key == "tsk_db-down" {
			return "", errors.New("connection refused")
		}
		return "", nil
	}
	h := newTestHandler(t, d, append(testRoutes(),
		api.Route{Pattern: "GET /v1/panic", Auth: api.Public, Handler: func(http.ResponseWriter, *http.Request) { panic("boom") }}))
	bearer := func(tok string) reqOpt { return withHeader("Authorization", "Bearer "+tok) }
	assertError(t, "proxy key authenticator failure", do(h, "POST", "/v1/chat/completions", bearer("tsk_db-down")), 500, "internal", v1Internal)
	assertError(t, "proxy key authenticator without user", do(h, "POST", "/v1/chat/completions", bearer("tsk_nobody")), 500, "internal", v1Internal)
	assertError(t, "panic on /v1", do(h, "GET", "/v1/panic"), 500, "internal", v1Internal)
	assertError(t, "session authenticator failure", do(h, "GET", "/api/me", bearer("tss_db-down")), 500, "internal", "internal server error")
	assertError(t, "management panic", do(h, "GET", "/api/panic"), 500, "internal", "internal server error")
}
