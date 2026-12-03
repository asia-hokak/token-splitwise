package management

import (
	"context"
	"errors"
	"net/http"
	"net/http/httptest"
	"testing"

	"github.com/asia-hokak/token-splitwise/server/internal/auth"
	"github.com/asia-hokak/token-splitwise/server/internal/management/api"
	"github.com/asia-hokak/token-splitwise/server/internal/storage/storagetest"
)

func TestUnwiredRevokerKeepsFriendship(t *testing.T) {
	pool := storagetest.NewDB(t)
	ctx := context.Background()
	if _, _, err := wire(ctx, pool, testDeps(), nil); err == nil {
		t.Fatal("wire accepted a nil revoker")
	}
	deps := testDeps()
	if _, _, err := wire(ctx, pool, deps, unwiredRevoker{}); err != nil {
		t.Fatal(err)
	}
	a, b := newUserID(t, pool, "alice"), newUserID(t, pool, "bob")
	if _, err := pool.Exec(ctx, `INSERT INTO friendships (user_a, user_b) VALUES (LEAST($1::uuid, $2::uuid), GREATEST($1::uuid, $2::uuid))`, a, b); err != nil {
		t.Fatal(err)
	}
	svc := auth.New(pool, unwiredRevoker{})
	if err := svc.RemoveFriend(ctx, a, b); !errors.Is(err, errRevokerUnwired) {
		t.Fatalf("RemoveFriend = %v, want the unwired revoker error", err)
	}
	var n int
	if err := pool.QueryRow(ctx, `SELECT count(*) FROM friendships`).Scan(&n); err != nil || n != 1 {
		t.Fatalf("friendship rows = %d, %v", n, err)
	}
}

func TestWiredRoutesAreServed(t *testing.T) {
	pool := storagetest.NewDB(t)
	deps := testDeps()
	deps.pool = pool
	routes, _, err := wire(context.Background(), pool, deps, unwiredRevoker{})
	if err != nil {
		t.Fatal(err)
	}
	h, err := newHandler(deps, routes)
	if err != nil {
		t.Fatal(err)
	}
	// Drives the real auth service: an invalid credential must be a 401, never a 500.
	for _, path := range []string{"/api/events", "/api/me", "/api/balances"} {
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
