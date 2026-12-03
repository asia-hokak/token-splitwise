package management

import (
	"net/http/httptest"
	"os"
	"path/filepath"
	"strings"
	"testing"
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
	write(filepath.Join(dist, "index.html"), "<!doctype html>INDEX")
	write(filepath.Join(dist, "assets", "app.js"), "console.log(1)")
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
