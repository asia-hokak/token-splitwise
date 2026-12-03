package management

import (
	"bytes"
	"crypto/rand"
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"testing"

	"github.com/jackc/pgx/v5/pgxpool"

	"github.com/asia-hokak/token-splitwise/server/internal/management/api"
	"github.com/asia-hokak/token-splitwise/server/internal/storage/storagetest"
)

func wiredHandler(t *testing.T) (http.Handler, *pgxpool.Pool) {
	t.Helper()
	pool := storagetest.NewDB(t)
	deps := testDeps()
	deps.pool = pool
	cfg := Config{CredentialKey: make([]byte, 32)}
	rand.Read(cfg.CredentialKey)
	routes, _, err := wire(t.Context(), cfg, pool, deps)
	if err != nil {
		t.Fatal(err)
	}
	h, err := newHandler(deps, routes)
	if err != nil {
		t.Fatal(err)
	}
	return h, pool
}

func serveJSON(h http.Handler, method, path, bearer string, body any) *httptest.ResponseRecorder {
	var buf bytes.Buffer
	if body != nil {
		json.NewEncoder(&buf).Encode(body)
	}
	req := httptest.NewRequest(method, path, &buf)
	if body != nil {
		req.Header.Set("Content-Type", "application/json")
	}
	if bearer != "" {
		req.Header.Set("Authorization", "Bearer "+bearer)
	}
	rec := httptest.NewRecorder()
	h.ServeHTTP(rec, req)
	return rec
}

func register(t *testing.T, h http.Handler, handle string) (id, token string) {
	t.Helper()
	rec := serveJSON(h, http.MethodPost, "/api/auth/register", "", map[string]string{
		"handle": handle, "display_name": handle, "password": rand.Text(), "session_mode": "bearer",
	})
	var out struct {
		Token string `json:"token"`
		User  struct {
			ID string `json:"id"`
		} `json:"user"`
	}
	if rec.Code != http.StatusCreated || json.Unmarshal(rec.Body.Bytes(), &out) != nil {
		t.Fatalf("register %s = %d %s", handle, rec.Code, rec.Body)
	}
	return out.User.ID, out.Token
}

func TestWiredRoutesAreServed(t *testing.T) {
	h, _ := wiredHandler(t)
	// Drives the real auth service: an invalid credential must be a 401, never a 500.
	for _, path := range []string{"/api/events", "/api/me", "/api/balances", "/api/providers", "/v1/models"} {
		for name, set := range map[string]func(*http.Request){
			"none":   func(*http.Request) {},
			"bearer": func(r *http.Request) { r.Header.Set("Authorization", "Bearer tss_invalid") },
			"cookie": func(r *http.Request) { r.AddCookie(&http.Cookie{Name: api.SessionCookie, Value: "tss_invalid"}) },
		} {
			req := httptest.NewRequest(http.MethodGet, path, nil)
			set(req)
			rec := httptest.NewRecorder()
			h.ServeHTTP(rec, req)
			if rec.Code != http.StatusUnauthorized {
				t.Errorf("GET %s with %s credential = %d %s, want 401", path, name, rec.Code, rec.Body)
			}
		}
	}
}

func TestWiredShareRevocationLetsFriendsPart(t *testing.T) {
	h, pool := wiredHandler(t)
	a, token := register(t, h, "alice")
	b, _ := register(t, h, "bob")
	if _, err := pool.Exec(t.Context(), `INSERT INTO friendships (user_a, user_b) VALUES (LEAST($1::uuid, $2::uuid), GREATEST($1::uuid, $2::uuid))`, a, b); err != nil {
		t.Fatal(err)
	}
	if rec := serveJSON(h, http.MethodDelete, "/api/friends/"+b, token, nil); rec.Code != http.StatusNoContent {
		t.Fatalf("DELETE /api/friends = %d %s, want 204", rec.Code, rec.Body)
	}
	var n int
	if err := pool.QueryRow(t.Context(), `SELECT count(*) FROM friendships`).Scan(&n); err != nil || n != 0 {
		t.Fatalf("friendship rows = %d, %v", n, err)
	}
}
