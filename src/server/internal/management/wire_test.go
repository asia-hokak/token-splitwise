package management

import (
	"bytes"
	"context"
	"crypto/rand"
	"encoding/json"
	"net"
	"net/http"
	"net/http/httptest"
	"testing"
	"time"

	"github.com/jackc/pgx/v5/pgxpool"

	"github.com/asia-hokak/token-splitwise/server/internal/management/api"
	"github.com/asia-hokak/token-splitwise/server/internal/storage/storagetest"
)

func wiredHandler(t *testing.T) (http.Handler, *pgxpool.Pool) {
	t.Helper()
	h, pool, _ := wiredHub(t)
	return h, pool
}

func wiredHub(t *testing.T) (http.Handler, *pgxpool.Pool, *eventHub) {
	t.Helper()
	return wiredWith(t, testDeps())
}

func wiredWith(t *testing.T, deps *handlerDeps) (http.Handler, *pgxpool.Pool, *eventHub) {
	t.Helper()
	pool := storagetest.NewDB(t)
	deps.pool = pool
	cfg := Config{CredentialKey: make([]byte, 32)}
	rand.Read(cfg.CredentialKey)
	routes, hub, err := wire(t.Context(), cfg, pool, deps)
	if err != nil {
		t.Fatal(err)
	}
	h, err := newHandler(deps, routes)
	if err != nil {
		t.Fatal(err)
	}
	return h, pool, hub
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

func TestWiredModelsListIsRateLimitedPerUser(t *testing.T) {
	deps := testDeps()
	deps.limiters[api.ProxyLimit] = api.NewLimiter(1, time.Minute)
	h, _, _ := wiredWith(t, deps)
	_, token := register(t, h, "alice")
	var keys []string
	for range 2 {
		rec := serveJSON(h, http.MethodPost, "/api/me/api-keys", token, map[string]string{"name": "k"})
		var k struct{ Secret string }
		if rec.Code != http.StatusCreated || json.Unmarshal(rec.Body.Bytes(), &k) != nil {
			t.Fatalf("create key = %d %s", rec.Code, rec.Body)
		}
		keys = append(keys, k.Secret)
	}

	if rec := serveJSON(h, http.MethodGet, "/v1/models", keys[0], nil); rec.Code != http.StatusOK {
		t.Fatalf("first GET /v1/models = %d %s", rec.Code, rec.Body)
	}
	rec := serveJSON(h, http.MethodGet, "/v1/models", keys[1], nil)
	assertError(t, "GET /v1/models with the user's other key", rec, 429, "rate_limited", v1RateLimited)
	if rec.Header().Get("Retry-After") != "60" {
		t.Errorf("Retry-After %q, want 60", rec.Header().Get("Retry-After"))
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

func TestWiredEventStreamFollowsItsSession(t *testing.T) {
	h, _, hub := wiredHub(t)
	hub.recheck = 50 * time.Millisecond
	srv := httptest.NewServer(h)
	t.Cleanup(func() { hub.close(); srv.Close() })
	_, token := register(t, h, "alice")

	s, resp := openStream(t, srv, token, "")
	if s == nil {
		t.Fatalf("open stream = %d", resp.StatusCode)
	}
	select {
	case <-s.closed:
		t.Fatal("stream with a valid session ended at a re-check")
	case <-time.After(300 * time.Millisecond):
	}
	if rec := serveJSON(h, http.MethodPost, "/api/auth/logout", token, nil); rec.Code != http.StatusNoContent {
		t.Fatalf("logout = %d %s", rec.Code, rec.Body)
	}
	select {
	case <-s.closed:
	case <-time.After(2 * time.Second):
		t.Fatal("stream outlived logout")
	}
}

func TestWiredFriendAcceptReachesRequesterStream(t *testing.T) {
	h, pool, hub := wiredHub(t)
	ctx, cancel := context.WithCancel(context.Background())
	stopped := make(chan struct{})
	go func() { hub.listen(ctx); close(stopped) }()
	srv := httptest.NewServer(h)
	t.Cleanup(func() { hub.close(); srv.Close(); cancel(); <-stopped })
	waitListening(t, pool)
	_, aliceToken := register(t, h, "alice")
	_, bobToken := register(t, h, "bob")

	rec := serveJSON(h, http.MethodPost, "/api/friend-requests", aliceToken, map[string]string{"handle": "bob"})
	var fr struct{ ID string }
	if rec.Code != http.StatusCreated || json.Unmarshal(rec.Body.Bytes(), &fr) != nil {
		t.Fatalf("send friend request = %d %s", rec.Code, rec.Body)
	}
	s, resp := openStream(t, srv, aliceToken, "")
	if s == nil {
		t.Fatalf("open stream = %d", resp.StatusCode)
	}
	if rec := serveJSON(h, http.MethodPost, "/api/friend-requests/"+fr.ID+"/accept", bobToken, nil); rec.Code != http.StatusOK {
		t.Fatalf("accept = %d %s", rec.Code, rec.Body)
	}
	var ev struct {
		Type         string `json:"type"`
		Notification struct {
			Kind    string `json:"kind"`
			Subject struct{ Type, ID string }
		} `json:"notification"`
	}
	if err := json.Unmarshal([]byte(s.next(t).data), &ev); err != nil {
		t.Fatal(err)
	}
	if ev.Type != "notification" || ev.Notification.Kind != "friend_request_accepted" ||
		ev.Notification.Subject.Type != "friend_request" || ev.Notification.Subject.ID != fr.ID {
		t.Fatalf("event = %+v", ev)
	}
}

// The change keeps the session that made it and revokes the rest, so only that session's
// stream survives to carry the notification.
func TestWiredPasswordChangeReachesOwnStream(t *testing.T) {
	h, pool, hub := wiredHub(t)
	ctx, cancel := context.WithCancel(context.Background())
	stopped := make(chan struct{})
	go func() { hub.listen(ctx); close(stopped) }()
	srv := httptest.NewServer(h)
	t.Cleanup(func() { hub.close(); srv.Close(); cancel(); <-stopped })
	waitListening(t, pool)

	password := rand.Text()
	rec := serveJSON(h, http.MethodPost, "/api/auth/register", "", map[string]string{
		"handle": "alice", "display_name": "alice", "password": password, "session_mode": "bearer",
	})
	var reg struct{ Token string }
	if rec.Code != http.StatusCreated || json.Unmarshal(rec.Body.Bytes(), &reg) != nil {
		t.Fatalf("register = %d %s", rec.Code, rec.Body)
	}
	s, resp := openStream(t, srv, reg.Token, "")
	if s == nil {
		t.Fatalf("open stream = %d", resp.StatusCode)
	}
	if rec := serveJSON(h, http.MethodPost, "/api/me/password", reg.Token, map[string]string{
		"current_password": password, "new_password": rand.Text(),
	}); rec.Code != http.StatusNoContent {
		t.Fatalf("change password = %d %s", rec.Code, rec.Body)
	}
	var ev struct {
		Type         string `json:"type"`
		Notification struct {
			Kind    string          `json:"kind"`
			Title   string          `json:"title"`
			Body    string          `json:"body"`
			Subject json.RawMessage `json:"subject"`
		} `json:"notification"`
	}
	if err := json.Unmarshal([]byte(s.next(t).data), &ev); err != nil {
		t.Fatal(err)
	}
	n := ev.Notification
	if ev.Type != "notification" || n.Kind != "password_changed" || n.Title != "Your password was changed" ||
		n.Body != "All your other sessions were signed out. If this wasn't you, contact your server's admin." ||
		n.Subject != nil {
		t.Fatalf("event = %+v, subject %s", ev, n.Subject)
	}
}

// A proxy stream outlives any shutdown grace: its context must be cancelled while the server
// still waits, so the handler books the usage the upstream already billed before exit.
func TestServeCancelsInFlightRequestsAtShutdown(t *testing.T) {
	ln, err := net.Listen("tcp", "127.0.0.1:0")
	if err != nil {
		t.Fatal(err)
	}
	addr := ln.Addr().String()
	ln.Close()

	started, cancelled := make(chan struct{}), make(chan struct{})
	h := http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		w.WriteHeader(http.StatusOK)
		http.NewResponseController(w).Flush()
		close(started)
		<-r.Context().Done()
		close(cancelled)
	})
	ctx, stop := context.WithCancel(t.Context())
	defer stop()
	done := make(chan error, 1)
	go func() { done <- serve(ctx, Config{HTTPAddr: addr}, h, func() {}) }()

	var resp *http.Response
	for deadline := time.Now().Add(5 * time.Second); ; time.Sleep(20 * time.Millisecond) {
		if resp, err = http.Get("http://" + addr); err == nil {
			break
		}
		if time.Now().After(deadline) {
			t.Fatal(err)
		}
	}
	defer resp.Body.Close()
	<-started
	stop()

	select {
	case err := <-done:
		if err != nil {
			t.Fatalf("serve = %v, want a clean shutdown", err)
		}
	case <-time.After(30 * time.Second):
		t.Fatal("serve did not return")
	}
	select {
	case <-cancelled:
	default:
		t.Fatal("in-flight request was never cancelled")
	}
}
