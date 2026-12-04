package management

import (
	"bytes"
	"context"
	"crypto/rand"
	"encoding/json"
	"net"
	"net/http"
	"net/http/httptest"
	"strings"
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
	cfg := config{CredentialKey: make([]byte, 32)}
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
	id, token, _ = registerWithPassword(t, h, handle)
	return id, token
}

func registerWithPassword(t *testing.T, h http.Handler, handle string) (id, token, password string) {
	t.Helper()
	password = rand.Text()
	rec := serveJSON(h, http.MethodPost, "/api/auth/register", "", map[string]string{
		"handle": handle, "display_name": handle, "password": password, "session_mode": "bearer",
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
	return out.User.ID, out.Token, password
}

func login(t *testing.T, h http.Handler, handle, password string) string {
	t.Helper()
	rec := serveJSON(h, http.MethodPost, "/api/auth/login", "", map[string]string{
		"handle": handle, "password": password, "session_mode": "bearer",
	})
	var out struct{ Token string }
	if rec.Code != http.StatusOK || json.Unmarshal(rec.Body.Bytes(), &out) != nil {
		t.Fatalf("login %s = %d %s", handle, rec.Code, rec.Body)
	}
	return out.Token
}

// serveListening serves h with the hub listening, as Run does.
func serveListening(t *testing.T, h http.Handler, pool *pgxpool.Pool, hub *eventHub) *httptest.Server {
	t.Helper()
	ctx, cancel := context.WithCancel(context.Background())
	stopped := make(chan struct{})
	go func() { hub.listen(ctx); close(stopped) }()
	srv := httptest.NewServer(h)
	t.Cleanup(func() { hub.close(); srv.Close(); cancel(); <-stopped })
	waitListening(t, pool)
	return srv
}

func mustOpen(t *testing.T, srv *httptest.Server, token string) *stream {
	t.Helper()
	s, resp := openStream(t, srv, token, "")
	if s == nil {
		t.Fatalf("open stream = %d", resp.StatusCode)
	}
	return s
}

// endsAtOnce is far below the session re-check, so only revocation itself can end a stream.
const endsAtOnce = time.Second

func (s *stream) endsAtOnce(t *testing.T, what string) {
	t.Helper()
	select {
	case <-s.closed:
	case <-time.After(endsAtOnce):
		t.Fatalf("stream still open %v after %s", endsAtOnce, what)
	}
}

func (s *stream) staysOpen(t *testing.T, what string) {
	t.Helper()
	select {
	case <-s.closed:
		t.Fatalf("stream ended after %s", what)
	case <-time.After(300 * time.Millisecond):
	}
}

// ids drains a closed stream's frames.
func (s *stream) ids() []string {
	var ids []string
	for {
		select {
		case f := <-s.frames:
			ids = append(ids, f.id)
		default:
			return ids
		}
	}
}

func TestWiredRoutesAreServed(t *testing.T) {
	h, _ := wiredHandler(t)
	// Drives the real auth service: an invalid credential must be a 401, never a 500.
	for _, path := range []string{"/api/events", "/api/me", "/api/me/preferences", "/api/balances", "/api/providers", "/v1/models"} {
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

func TestWiredPreferencesWithBearer(t *testing.T) {
	h, _ := wiredHandler(t)
	_, token := register(t, h, "alice")
	if rec := serveJSON(h, http.MethodPut, "/api/me/preferences", token, map[string]any{"theme": "nord", "mode": nil}); rec.Code != http.StatusOK {
		t.Fatalf("PUT = %d %s", rec.Code, rec.Body)
	}
	if rec := serveJSON(h, http.MethodGet, "/api/me/preferences", token, nil); rec.Code != http.StatusOK || !strings.Contains(rec.Body.String(), `"theme":"nord"`) {
		t.Fatalf("GET = %d %s", rec.Code, rec.Body)
	}
}

func getMeWithCookies(h http.Handler, cookieHeader string) *httptest.ResponseRecorder {
	req := httptest.NewRequest(http.MethodGet, "/api/me", nil)
	req.Header.Set("Cookie", cookieHeader)
	rec := httptest.NewRecorder()
	h.ServeHTTP(rec, req)
	return rec
}

func TestWiredSessionCookieNeedsHostPrefix(t *testing.T) {
	h, _ := wiredHandler(t)
	alice, aliceToken := register(t, h, "alice")
	_, bobToken := register(t, h, "bob")

	rec := getMeWithCookies(h, "ts_session="+aliceToken)
	if rec.Code != http.StatusUnauthorized || errorCode(t, rec) != "unauthorized" {
		t.Errorf("old cookie name = %d %s, want 401", rec.Code, rec.Body)
	}
	if sc := rec.Header().Values("Set-Cookie"); len(sc) != 0 {
		t.Errorf("old cookie name: Set-Cookie = %q, want none", sc)
	}

	// A sibling subdomain can plant ts_session; it must never win over the victim's cookie.
	for _, header := range []string{
		"__Host-ts_session=" + aliceToken,
		"ts_session=" + bobToken + "; __Host-ts_session=" + aliceToken,
		"__Host-ts_session=" + aliceToken + "; ts_session=" + bobToken,
	} {
		rec := getMeWithCookies(h, header)
		var me struct{ ID string }
		if rec.Code != http.StatusOK || json.Unmarshal(rec.Body.Bytes(), &me) != nil || me.ID != alice {
			t.Errorf("Cookie %q = %d %s, want alice %s", header, rec.Code, rec.Body, alice)
		}
	}
}

func TestWiredEventsIgnoreOldCookieName(t *testing.T) {
	h, _, hub := wiredHub(t)
	srv := httptest.NewServer(h)
	t.Cleanup(func() { hub.close(); srv.Close() })
	_, token := register(t, h, "alice")

	for _, tt := range []struct {
		cookie string
		status int
	}{{"", 401}, {"ts_session", 401}, {"__Host-ts_session", 200}} {
		_, resp := openStreamWith(t, srv, "", func(r *http.Request) {
			r.Header.Del("Authorization")
			if tt.cookie != "" {
				r.AddCookie(&http.Cookie{Name: tt.cookie, Value: token})
			}
		})
		if resp.StatusCode != tt.status {
			t.Errorf("events with cookie %q = %d, want %d", tt.cookie, resp.StatusCode, tt.status)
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

func TestWiredProviderCreateIsRateLimitedPerUser(t *testing.T) {
	h, _ := wiredHandler(t)
	_, alice := register(t, h, "alice")
	_, bob := register(t, h, "bob")
	for i := range 60 {
		if rec := serveJSON(h, http.MethodPost, "/api/providers", alice, map[string]string{}); rec.Code != http.StatusBadRequest {
			t.Fatalf("POST /providers %d = %d %s, want 400", i+1, rec.Code, rec.Body)
		}
	}
	rec := serveJSON(h, http.MethodPost, "/api/providers", alice, map[string]string{})
	assertError(t, "61st POST /providers", rec, 429, "rate_limited", "too many requests; retry later")
	if rec.Header().Get("Retry-After") != "60" {
		t.Errorf("Retry-After %q, want 60", rec.Header().Get("Retry-After"))
	}
	if rec := serveJSON(h, http.MethodPost, "/api/providers", bob, map[string]string{}); rec.Code != http.StatusBadRequest {
		t.Fatalf("other user's POST /providers = %d %s, want 400", rec.Code, rec.Body)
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

// Handlers lowercase path ids before the services check them.
func TestWiredUppercaseIDsResolveLikeLowercase(t *testing.T) {
	h, _ := wiredHandler(t)
	_, token := register(t, h, "alice")
	for collection, body := range map[string]any{
		"/api/groups": map[string]string{"name": "Team"},
		"/api/providers": map[string]any{"kind": "anthropic", "display_name": "Claude", "credential": rand.Text(),
			"models": []string{"model-a"}, "visibility": "friends"},
	} {
		rec := serveJSON(h, http.MethodPost, collection, token, body)
		var created struct{ ID string }
		if rec.Code != http.StatusCreated || json.Unmarshal(rec.Body.Bytes(), &created) != nil {
			t.Fatalf("POST %s = %d %s", collection, rec.Code, rec.Body)
		}
		lower := serveJSON(h, http.MethodGet, collection+"/"+created.ID, token, nil)
		upper := serveJSON(h, http.MethodGet, collection+"/"+strings.ToUpper(created.ID), token, nil)
		if lower.Code != http.StatusOK || upper.Code != lower.Code || upper.Body.String() != lower.Body.String() {
			t.Errorf("GET %s/{id}: lowercase %d %s, uppercase %d %s", collection, lower.Code, lower.Body, upper.Code, upper.Body)
		}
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
	srv := serveListening(t, h, pool, hub)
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
	srv := serveListening(t, h, pool, hub)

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

func TestWiredPasswordChangeEndsOtherSessionsStreams(t *testing.T) {
	h, pool, hub := wiredHub(t)
	srv := serveListening(t, h, pool, hub)
	alice, s1Token, password := registerWithPassword(t, h, "alice")
	s2Token := login(t, h, "alice", password)
	s1, s2 := mustOpen(t, srv, s1Token), mustOpen(t, srv, s2Token)

	if rec := serveJSON(h, http.MethodPost, "/api/me/password", s1Token, map[string]string{
		"current_password": password, "new_password": rand.Text(),
	}); rec.Code != http.StatusNoContent {
		t.Fatalf("change password = %d %s", rec.Code, rec.Body)
	}
	after := notify(t, pool, alice, "after the change")
	s2.endsAtOnce(t, "its session was revoked by a password change")
	for _, id := range s2.ids() {
		if id == after {
			t.Fatalf("revoked stream received %s, inserted after the revocation", after)
		}
	}

	var ev struct {
		Notification struct{ Kind string } `json:"notification"`
	}
	if err := json.Unmarshal([]byte(s1.next(t).data), &ev); err != nil || ev.Notification.Kind != "password_changed" {
		t.Fatalf("own stream: %+v, %v", ev, err)
	}
	if f := s1.next(t); f.id != after {
		t.Fatalf("own stream: frame %+v, want %s", f, after)
	}
	s1.staysOpen(t, "a password change it made")
}

func TestWiredLogoutEndsItsStreamAtOnce(t *testing.T) {
	h, pool, hub := wiredHub(t)
	srv := serveListening(t, h, pool, hub)
	_, token := register(t, h, "alice")
	s := mustOpen(t, srv, token)
	if rec := serveJSON(h, http.MethodPost, "/api/auth/logout", token, nil); rec.Code != http.StatusNoContent {
		t.Fatalf("logout = %d %s", rec.Code, rec.Body)
	}
	s.endsAtOnce(t, "logout")
}

func TestWiredLogoutAllEndsRevokedStreamsAtOnce(t *testing.T) {
	h, pool, hub := wiredHub(t)
	srv := serveListening(t, h, pool, hub)
	alice, s1Token, password := registerWithPassword(t, h, "alice")
	s2Token := login(t, h, "alice", password)
	_, bobToken := register(t, h, "bob")
	s1, s2, bob := mustOpen(t, srv, s1Token), mustOpen(t, srv, s2Token), mustOpen(t, srv, bobToken)

	if rec := serveJSON(h, http.MethodPost, "/api/auth/logout-all", s1Token, map[string]bool{"keep_current": true}); rec.Code != http.StatusNoContent {
		t.Fatalf("logout-all keeping current = %d %s", rec.Code, rec.Body)
	}
	s2.endsAtOnce(t, "logout-all from another session")
	live := notify(t, pool, alice, "live")
	if f := s1.next(t); f.id != live {
		t.Fatalf("kept stream: frame %+v, want %s", f, live)
	}

	if rec := serveJSON(h, http.MethodPost, "/api/auth/logout-all", s1Token, nil); rec.Code != http.StatusNoContent {
		t.Fatalf("logout-all = %d %s", rec.Code, rec.Body)
	}
	s1.endsAtOnce(t, "logout-all")
	bob.staysOpen(t, "another user's logout-all")
}

func TestWiredRolledBackPasswordChangeEndsNoStream(t *testing.T) {
	h, pool, hub := wiredHub(t)
	srv := serveListening(t, h, pool, hub)
	_, s1Token, password := registerWithPassword(t, h, "alice")
	s2Token := login(t, h, "alice", password)
	s2 := mustOpen(t, srv, s2Token)
	// Fails the change's last statement, after the sessions were revoked in its transaction.
	if _, err := pool.Exec(t.Context(), `
		CREATE FUNCTION fail_insert() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN RAISE EXCEPTION 'injected'; END $$;
		CREATE TRIGGER fail_insert BEFORE INSERT ON notifications FOR EACH ROW EXECUTE FUNCTION fail_insert();`); err != nil {
		t.Fatal(err)
	}

	if rec := serveJSON(h, http.MethodPost, "/api/me/password", s1Token, map[string]string{
		"current_password": password, "new_password": rand.Text(),
	}); rec.Code != http.StatusInternalServerError {
		t.Fatalf("failed change password = %d %s", rec.Code, rec.Body)
	}
	s2.staysOpen(t, "a rolled-back password change")
	if rec := serveJSON(h, http.MethodGet, "/api/me", s2Token, nil); rec.Code != http.StatusOK {
		t.Fatalf("session after a rolled-back change = %d", rec.Code)
	}
}

func TestWiredSessionEvictionEndsItsStream(t *testing.T) {
	h, pool, hub := wiredHub(t)
	srv := serveListening(t, h, pool, hub)
	alice, oldest, password := registerWithPassword(t, h, "alice")
	s := mustOpen(t, srv, oldest)
	if _, err := pool.Exec(t.Context(), `INSERT INTO sessions (user_id, token_hash, expires_at)
		SELECT $1, sha256(gen_random_uuid()::text::bytea), now() + interval '1 day' FROM generate_series(1, 49)`, alice); err != nil {
		t.Fatal(err)
	}
	login(t, h, "alice", password)
	s.endsAtOnce(t, "its session was evicted by a newer login")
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
	go func() { done <- serve(ctx, config{HTTPAddr: addr}, h, func() {}) }()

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
