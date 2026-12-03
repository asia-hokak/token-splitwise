package management

import (
	"bytes"
	"compress/gzip"
	"io"
	"math/rand/v2"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"slices"
	"strconv"
	"strings"
	"testing"
	"time"

	"github.com/asia-hokak/token-splitwise/server/internal/management/api"
)

var (
	indexHTML = "<!doctype html>INDEX" + strings.Repeat("<!-- padding -->", 100)
	bigJS     = strings.Repeat("export const greeting = 'hello';\n", 200)
	woff2     = strings.Repeat("\x00", 4096)
	noise     = func() string {
		b := make([]byte, 4096)
		rand.NewChaCha8([32]byte{}).Read(b)
		return string(b)
	}()
)

func newDashboard(t *testing.T) *handlerDeps {
	t.Helper()
	base := t.TempDir()
	dist := filepath.Join(base, "dist")
	write := func(p, s string) {
		if err := os.MkdirAll(filepath.Dir(p), 0o755); err != nil {
			t.Fatal(err)
		}
		if err := os.WriteFile(p, []byte(s), 0o644); err != nil {
			t.Fatal(err)
		}
	}
	write(filepath.Join(dist, "index.html"), indexHTML)
	write(filepath.Join(dist, "assets", "app.js"), "console.log(1)")
	write(filepath.Join(dist, "assets", "big.js"), bigJS)
	write(filepath.Join(dist, "assets", "font.woff2"), woff2)
	write(filepath.Join(dist, "assets", "noise.txt"), noise)
	write(filepath.Join(dist, "theme-init.js"), "theme()")
	write(filepath.Join(base, "secret.txt"), "OUTSIDE-SECRET")
	if err := os.Symlink(filepath.Join(base, "secret.txt"), filepath.Join(dist, "leak.txt")); err != nil {
		t.Fatal(err)
	}
	root, err := os.OpenRoot(dist)
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { root.Close() })
	d := testDeps()
	d.dashboard = root.FS()
	return d
}

func TestDashboardServing(t *testing.T) {
	h := newTestHandler(t, newDashboard(t), testRoutes())

	asset := do(h, "GET", "/assets/app.js")
	if asset.Code != 200 || asset.Body.String() != "console.log(1)" ||
		!strings.Contains(asset.Header().Get("Content-Type"), "javascript") {
		t.Fatalf("asset = %d %q %q", asset.Code, asset.Body, asset.Header().Get("Content-Type"))
	}
	if asset.Header().Get("Content-Security-Policy") != dashboardCSP {
		t.Errorf("dashboard CSP = %q", asset.Header().Get("Content-Security-Policy"))
	}

	for _, p := range []string{"/", "/borrow", "/groups/1", "/auth/login", "/settings/profile", "/assets", "/apix"} {
		rec := do(h, "GET", p)
		if rec.Code != 200 || !strings.Contains(rec.Body.String(), "INDEX") {
			t.Errorf("GET %s = %d %q, want index.html", p, rec.Code, rec.Body)
		}
	}
	if rec := do(h, "POST", "/settings"); rec.Code != 404 {
		t.Errorf("POST to a dashboard path = %d, want 404", rec.Code)
	}
}

func TestDashboardNeverServesAPIPaths(t *testing.T) {
	h := newTestHandler(t, newDashboard(t), testRoutes())
	for _, p := range []string{
		"/api", "/api/", "/api/unknown", "/api/auth/unknown", "/api/events", "/api/panic/x",
		"/v1", "/v1/models", "/healthz/x",
	} {
		rec := do(h, "GET", p)
		if strings.Contains(rec.Body.String(), "INDEX") || rec.Code != 404 || errorCode(t, rec) != "not_found" {
			t.Errorf("GET %s = %d %q, want a 404 JSON envelope", p, rec.Code, rec.Body)
		}
		if rec.Header().Get("Content-Security-Policy") != apiCSP {
			t.Errorf("GET %s got CSP %q", p, rec.Header().Get("Content-Security-Policy"))
		}
	}
}

func TestDashboardNoEscape(t *testing.T) {
	h := newTestHandler(t, newDashboard(t), testRoutes())
	for _, p := range []string{"/../secret.txt", "/assets/../../secret.txt", "/leak.txt", "/%2e%2e/secret.txt"} {
		req := httptest.NewRequest("GET", "/", nil)
		req.URL.Path = p
		rec := httptest.NewRecorder()
		h.ServeHTTP(rec, req)
		if strings.Contains(rec.Body.String(), "OUTSIDE-SECRET") {
			t.Errorf("GET %s escaped the dashboard root", p)
		}
	}
}

func TestNoDashboardIsAPIOnly(t *testing.T) {
	rec := do(newTestHandler(t, testDeps(), testRoutes()), "GET", "/")
	if rec.Code != 404 || errorCode(t, rec) != "not_found" {
		t.Fatalf("GET / without a dashboard = %d %s", rec.Code, rec.Body)
	}
}

func TestDashboardCaching(t *testing.T) {
	h := newTestHandler(t, newDashboard(t), testRoutes())
	tests := []struct{ path, cache string }{
		{"/assets/app.js", "public, max-age=31536000, immutable"},
		{"/theme-init.js", "no-cache"},
		{"/", "no-cache"},
		{"/index.html", "no-cache"},
		{"/borrow", "no-cache"},
	}
	for _, tt := range tests {
		rec := do(h, "GET", tt.path)
		if rec.Code != 200 || rec.Header().Get("Cache-Control") != tt.cache || rec.Header().Get("Content-Security-Policy") != dashboardCSP {
			t.Errorf("GET %s = %d Cache-Control %q CSP %q", tt.path, rec.Code, rec.Header().Get("Cache-Control"), rec.Header().Get("Content-Security-Policy"))
		}
	}
	missing := do(h, "GET", "/assets/app-oldhash.js")
	if missing.Code != 404 || strings.Contains(missing.Body.String(), "INDEX") || missing.Header().Get("Cache-Control") != "no-store" {
		t.Errorf("missing asset = %d %q Cache-Control %q", missing.Code, missing.Body, missing.Header().Get("Cache-Control"))
	}
	want := "default-src 'self'; script-src 'self'; style-src 'self'; font-src 'self'; img-src 'self' data:; " +
		"connect-src 'self'; frame-ancestors 'none'; base-uri 'self'; form-action 'self'"
	if dashboardCSP != want {
		t.Errorf("dashboard CSP = %q", dashboardCSP)
	}
}

func gunzip(t *testing.T, b []byte) string {
	t.Helper()
	zr, err := gzip.NewReader(bytes.NewReader(b))
	if err != nil {
		t.Fatal(err)
	}
	out, err := io.ReadAll(zr)
	if err != nil {
		t.Fatal(err)
	}
	return string(out)
}

func varies(rec *httptest.ResponseRecorder) bool {
	for _, v := range rec.Header().Values("Vary") {
		if slices.Contains(strings.Split(v, ","), "Accept-Encoding") {
			return true
		}
	}
	return false
}

func TestDashboardGzipNegotiation(t *testing.T) {
	h := newTestHandler(t, newDashboard(t), testRoutes())
	tests := []struct {
		accept string
		gzip   bool
	}{
		{"", false},
		{"gzip", true},
		{"gzip, deflate, br", true},
		{"GZIP;Q=0.5", true},
		{"br, *", true},
		{"br, *;q=0.1", true},
		{"x-gzip", true},
		{"gzip;q=0", false},
		{"gzip;q=0.000", false},
		{"gzip;q=0, *", false},
		{"*;q=0", false},
		{"deflate, br", false},
		{"identity", false},
		{"gzip;q=nonsense", false},
	}
	for _, tt := range tests {
		rec := do(h, "GET", "/assets/big.js", withHeader("Accept-Encoding", tt.accept))
		body := rec.Body.String()
		if tt.gzip {
			if rec.Header().Get("Content-Encoding") != "gzip" {
				t.Errorf("%q: Content-Encoding = %q, want gzip", tt.accept, rec.Header().Get("Content-Encoding"))
				continue
			}
			body = gunzip(t, rec.Body.Bytes())
		} else if rec.Header().Get("Content-Encoding") != "" {
			t.Errorf("%q: Content-Encoding = %q, want identity", tt.accept, rec.Header().Get("Content-Encoding"))
		}
		if rec.Code != 200 || body != bigJS {
			t.Errorf("%q: %d, body differs from the file", tt.accept, rec.Code)
		}
		if rec.Header().Get("Content-Length") != strconv.Itoa(rec.Body.Len()) {
			t.Errorf("%q: Content-Length %q, body %d bytes", tt.accept, rec.Header().Get("Content-Length"), rec.Body.Len())
		}
		if !varies(rec) {
			t.Errorf("%q: Vary = %q, want Accept-Encoding", tt.accept, rec.Header().Values("Vary"))
		}
		if !strings.Contains(rec.Header().Get("Content-Type"), "javascript") ||
			rec.Header().Get("Cache-Control") != "public, max-age=31536000, immutable" ||
			rec.Header().Get("Content-Security-Policy") != dashboardCSP {
			t.Errorf("%q: headers changed: %v", tt.accept, rec.Header())
		}
	}
}

func TestDashboardGzipHeadRangeAndConditional(t *testing.T) {
	h := newTestHandler(t, newDashboard(t), testRoutes())
	gz := do(h, "GET", "/assets/big.js", withHeader("Accept-Encoding", "gzip"))

	head := do(h, "HEAD", "/assets/big.js", withHeader("Accept-Encoding", "gzip"))
	if head.Code != 200 || head.Header().Get("Content-Encoding") != "gzip" || head.Body.Len() != 0 ||
		head.Header().Get("Content-Length") != strconv.Itoa(gz.Body.Len()) || !varies(head) {
		t.Errorf("HEAD gzip = %d %v body %d", head.Code, head.Header(), head.Body.Len())
	}
	plainHead := do(h, "HEAD", "/assets/big.js")
	if plainHead.Code != 200 || plainHead.Header().Get("Content-Encoding") != "" ||
		plainHead.Header().Get("Content-Length") != strconv.Itoa(len(bigJS)) {
		t.Errorf("HEAD identity = %d %v", plainHead.Code, plainHead.Header())
	}

	stale := do(h, "GET", "/assets/big.js", withHeader("Accept-Encoding", "gzip"),
		withHeader("If-Unmodified-Since", "Mon, 01 Jan 2001 00:00:00 GMT"))
	if stale.Code != 412 || stale.Header().Get("Content-Encoding") != "" || stale.Header().Get("Content-Length") != "" {
		t.Errorf("failed precondition = %d %v", stale.Code, stale.Header())
	}
	rng := do(h, "GET", "/assets/big.js", withHeader("Accept-Encoding", "gzip"), withHeader("Range", "bytes=0-9"))
	if rng.Code != 206 || rng.Body.String() != bigJS[:10] || rng.Header().Get("Content-Length") != "10" {
		t.Errorf("Range = %d %q %v", rng.Code, rng.Body, rng.Header())
	}

	since := time.Now().UTC().Format(http.TimeFormat)
	for _, accept := range []string{"gzip", ""} {
		rec := do(h, "GET", "/assets/big.js", withHeader("Accept-Encoding", accept), withHeader("If-Modified-Since", since))
		if rec.Code != 304 || rec.Body.Len() != 0 || rec.Header().Get("Content-Encoding") != "" || rec.Header().Get("Last-Modified") == "" {
			t.Errorf("If-Modified-Since with %q = %d %v", accept, rec.Code, rec.Header())
		}
	}
	if gz.Header().Get("Last-Modified") == "" || gz.Header().Get("Last-Modified") != plainHead.Header().Get("Last-Modified") {
		t.Errorf("Last-Modified gzip %q identity %q", gz.Header().Get("Last-Modified"), plainHead.Header().Get("Last-Modified"))
	}
}

func TestDashboardGzipIndexKeepsHeaders(t *testing.T) {
	h := newTestHandler(t, newDashboard(t), testRoutes())
	for _, p := range []string{"/", "/index.html", "/borrow"} {
		rec := do(h, "GET", p, withHeader("Accept-Encoding", "gzip"))
		if rec.Code != 200 || rec.Header().Get("Content-Encoding") != "gzip" || gunzip(t, rec.Body.Bytes()) != indexHTML {
			t.Errorf("GET %s = %d Content-Encoding %q", p, rec.Code, rec.Header().Get("Content-Encoding"))
			continue
		}
		if rec.Header().Get("Cache-Control") != "no-cache" || rec.Header().Get("Content-Security-Policy") != dashboardCSP ||
			!strings.HasPrefix(rec.Header().Get("Content-Type"), "text/html") || !varies(rec) {
			t.Errorf("GET %s headers = %v", p, rec.Header())
		}
	}
}

func TestDashboardGzipSkips(t *testing.T) {
	h := newTestHandler(t, newDashboard(t), testRoutes())
	for _, tt := range []struct{ path, want string }{
		{"/assets/font.woff2", woff2},
		{"/assets/app.js", "console.log(1)"},
		{"/assets/noise.txt", noise},
		{"/assets/noise.txt", noise},
	} {
		p, want := tt.path, tt.want
		rec := do(h, "GET", p, withHeader("Accept-Encoding", "gzip"))
		if rec.Code != 200 || rec.Header().Get("Content-Encoding") != "" || rec.Body.String() != want ||
			rec.Header().Get("Content-Length") != strconv.Itoa(len(want)) {
			t.Errorf("GET %s = %d Content-Encoding %q", p, rec.Code, rec.Header().Get("Content-Encoding"))
		}
	}
}

func TestDashboardGzipReusesCache(t *testing.T) {
	h := newTestHandler(t, newDashboard(t), testRoutes())
	cached := func() []byte {
		e, ok := gzipCache.Load("assets/big.js")
		if !ok || e.(*gzipEntry).body == nil {
			t.Fatal("assets/big.js is not cached")
		}
		return e.(*gzipEntry).body
	}
	first := do(h, "GET", "/assets/big.js", withHeader("Accept-Encoding", "gzip"))
	firstBody := cached()
	second := do(h, "GET", "/assets/big.js", withHeader("Accept-Encoding", "gzip"))
	if &cached()[0] != &firstBody[0] || !bytes.Equal(first.Body.Bytes(), second.Body.Bytes()) {
		t.Error("the second request recompressed the file")
	}
}

func TestAPIResponsesAreNeverCompressed(t *testing.T) {
	sse := api.Route{Pattern: "GET /events", Auth: api.Session, Handler: func(w http.ResponseWriter, _ *http.Request) {
		w.Header().Set("Content-Type", "text/event-stream")
		io.WriteString(w, strings.Repeat("data: {\"kind\":\"ping\"}\n\n", 200))
	}}
	h := newTestHandler(t, newDashboard(t), append(testRoutes(), sse))
	gz := withHeader("Accept-Encoding", "gzip")
	for name, rec := range map[string]*httptest.ResponseRecorder{
		"GET /api/me":                   do(h, "GET", "/api/me", gz, withCookie(sessionToken)),
		"GET /api/events":               do(h, "GET", "/api/events", gz, withCookie(sessionToken)),
		"GET /api/unknown":              do(h, "GET", "/api/unknown", gz),
		"GET /healthz":                  do(h, "GET", "/healthz", gz),
		"POST /v1/chat/completions":     do(h, "POST", "/v1/chat/completions", gz, withHeader("Authorization", "Bearer "+proxyKey)),
		"GET /v1/models (unrouted 404)": do(h, "GET", "/v1/models", gz),
	} {
		if rec.Header().Get("Content-Encoding") != "" || varies(rec) {
			t.Errorf("%s compressed: %d %v", name, rec.Code, rec.Header())
		}
		if bytes.HasPrefix(rec.Body.Bytes(), []byte{0x1f, 0x8b}) || rec.Body.Len() == 0 {
			t.Errorf("%s body is gzip or empty: %d %q", name, rec.Code, rec.Body)
		}
	}
}
