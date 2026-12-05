package management

import (
	"bufio"
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"log/slog"
	"net"
	"net/http"
	"net/http/httptest"
	"net/netip"
	"net/url"
	"strings"
	"sync/atomic"
	"testing"
	"time"

	"github.com/jackc/pgx/v5/pgxpool"

	"github.com/asia-hokak/token-splitwise/server/internal/management/api"
	"github.com/asia-hokak/token-splitwise/server/internal/storage"
	"github.com/asia-hokak/token-splitwise/server/internal/storage/storagetest"
)

type frame struct{ id, data string }

type stream struct {
	frames chan frame
	closed chan struct{}
	cancel context.CancelFunc
}

func openStream(t *testing.T, srv *httptest.Server, userID, lastEventID string) (*stream, *http.Response) {
	t.Helper()
	return openStreamWith(t, srv, userID, func(r *http.Request) {
		if lastEventID != "" {
			r.Header.Set("Last-Event-ID", lastEventID)
		}
	})
}

func openStreamWith(t *testing.T, srv *httptest.Server, userID string, set func(*http.Request)) (*stream, *http.Response) {
	t.Helper()
	ctx, cancel := context.WithCancel(context.Background())
	req, _ := http.NewRequestWithContext(ctx, "GET", srv.URL+"/api/events", nil)
	req.Header.Set("Authorization", "Bearer "+userID)
	set(req)
	resp, err := srv.Client().Do(req)
	if err != nil {
		cancel()
		t.Fatal(err)
	}
	if resp.StatusCode != 200 {
		body, _ := io.ReadAll(resp.Body)
		cancel()
		resp.Body.Close()
		resp.Body = io.NopCloser(bytes.NewReader(body))
		return nil, resp
	}
	s := &stream{frames: make(chan frame, 100), closed: make(chan struct{}), cancel: cancel}
	t.Cleanup(func() { cancel(); resp.Body.Close() })
	go func() {
		defer close(s.closed)
		r := bufio.NewReader(resp.Body)
		var f frame
		for {
			line, err := r.ReadString('\n')
			if err != nil {
				return
			}
			line = strings.TrimRight(line, "\n")
			switch {
			case line == "" && f.data != "":
				s.frames <- f
				f = frame{}
			case strings.HasPrefix(line, "id: "):
				f.id = strings.TrimPrefix(line, "id: ")
			case strings.HasPrefix(line, "data: "):
				f.data = strings.TrimPrefix(line, "data: ")
			}
		}
	}()
	return s, resp
}

func (s *stream) next(t *testing.T) frame {
	t.Helper()
	select {
	case f := <-s.frames:
		return f
	case <-time.After(5 * time.Second):
		t.Fatal("no event within 5s")
		return frame{}
	}
}

func (s *stream) none(t *testing.T, wait time.Duration) {
	t.Helper()
	select {
	case f := <-s.frames:
		t.Fatalf("unexpected event %+v", f)
	case <-time.After(wait):
	}
}

// configure runs before the server starts, so the handlers never race with it.
func newEventServer(t *testing.T, configure ...func(*eventHub)) (*pgxpool.Pool, *eventHub, *httptest.Server) {
	t.Helper()
	pool := storagetest.NewDB(t)
	hub := newEventHub(pool)
	hub.sessionAuth = userIDAuth
	for _, c := range configure {
		c(hub)
	}
	ctx, cancel := context.WithCancel(context.Background())
	stopped := make(chan struct{})
	go func() { hub.listen(ctx); close(stopped) }()
	srv := httptest.NewServer(dbHandler(t, pool, append(notificationRoutes(pool), hub.route())))
	t.Cleanup(func() {
		hub.close()
		srv.Close()
		cancel()
		<-stopped
	})
	waitListening(t, pool)
	return pool, hub, srv
}

// waitListening blocks until the hub's LISTEN is active, so a NOTIFY cannot predate it.
func waitListening(t *testing.T, pool *pgxpool.Pool) {
	t.Helper()
	for deadline := time.Now().Add(5 * time.Second); time.Now().Before(deadline); time.Sleep(20 * time.Millisecond) {
		var n int
		if err := pool.QueryRow(context.Background(), `SELECT count(*) FROM pg_stat_activity
			WHERE datname = current_database() AND query = 'LISTEN `+notifyChannel+`'`).Scan(&n); err != nil {
			t.Fatal(err)
		}
		if n == 1 {
			return
		}
	}
	t.Fatal("hub never started listening")
}

func TestEventsSendAByteAtOnce(t *testing.T) {
	pool, _, srv := newEventServer(t)
	alice := newUserID(t, pool, "alice")
	req, _ := http.NewRequestWithContext(t.Context(), "GET", srv.URL+"/api/events", nil)
	req.Header.Set("Authorization", "Bearer "+alice)
	resp, err := srv.Client().Do(req)
	if err != nil {
		t.Fatal(err)
	}
	defer resp.Body.Close()

	const want = ": connected\n\n"
	got := make(chan string, 1)
	go func() {
		b := make([]byte, len(want))
		n, _ := io.ReadFull(resp.Body, b)
		got <- string(b[:n])
	}()
	select {
	case g := <-got:
		if g != want {
			t.Fatalf("first body bytes %q, want %q", g, want)
		}
	case <-time.After(time.Second):
		t.Fatal("no body byte within 1s of opening the stream")
	}
}

func TestEventsReplayAfterLastEventID(t *testing.T) {
	pool, _, srv := newEventServer(t)
	alice := newUserID(t, pool, "alice")
	oldest := notify(t, pool, alice, "oldest")
	middle := notify(t, pool, alice, "middle")
	newest := notify(t, pool, alice, "newest")

	s, _ := openStream(t, srv, alice, oldest)
	for _, want := range []string{oldest, middle, newest} {
		f := s.next(t)
		var ev struct {
			Type         string `json:"type"`
			Notification struct {
				ID, Kind string
			} `json:"notification"`
		}
		if err := json.Unmarshal([]byte(f.data), &ev); err != nil {
			t.Fatal(err)
		}
		if f.id != want || ev.Type != "notification" || ev.Notification.ID != want || ev.Notification.Kind != "friend_request" {
			t.Fatalf("frame %+v, want id %s", f, want)
		}
	}
	s.none(t, 300*time.Millisecond)
	s.cancel()

	s, _ = openStream(t, srv, alice, newest)
	for _, want := range []string{oldest, middle, newest} {
		if f := s.next(t); f.id != want {
			t.Fatalf("resume at the latest id: frame %+v, want %s", f, want)
		}
	}
	s.none(t, 300*time.Millisecond)
	live := notify(t, pool, alice, "live")
	if f := s.next(t); f.id != live {
		t.Fatalf("frame %+v, want the live notification %s", f, live)
	}
	s.none(t, 300*time.Millisecond)
}

func TestEventsReplayNeedsAnIssuedLastEventID(t *testing.T) {
	pool, _, srv := newEventServer(t)
	alice, bob := newUserID(t, pool, "alice"), newUserID(t, pool, "bob")
	oldest := notify(t, pool, alice, "oldest")
	bobs := notify(t, pool, bob, "bob's")
	notify(t, pool, alice, "newest")

	last := byte('0')
	if oldest[35] == '0' {
		last = '1'
	}
	mutated := oldest[:35] + string(last)
	for _, tc := range []struct {
		name string
		set  func(*http.Request)
	}{
		{"another user's id", byHeader(bobs)},
		{"another user's id by query", byQuery(bobs)},
		{"all-zero id", byHeader(zeroID)},
		{"mutated real id", byHeader(mutated)},
		{"uppercase never-issued id", byHeader(strings.ToUpper(mutated))},
	} {
		s, resp := openStreamWith(t, srv, alice, tc.set)
		if s == nil {
			t.Fatalf("%s: status %d", tc.name, resp.StatusCode)
		}
		s.none(t, 300*time.Millisecond)
		live := notify(t, pool, alice, "live")
		if f := s.next(t); f.id != live {
			t.Fatalf("%s: frame %+v, want the live notification %s", tc.name, f, live)
		}
		s.cancel()
	}
}

func byHeader(lastEventID string) func(*http.Request) {
	return func(r *http.Request) { r.Header.Set("Last-Event-ID", lastEventID) }
}

func byQuery(lastEventID string) func(*http.Request) {
	return func(r *http.Request) { r.URL.RawQuery = url.Values{"last_event_id": {lastEventID}}.Encode() }
}

func TestEventsResumeByQuery(t *testing.T) {
	pool, _, srv := newEventServer(t)
	alice := newUserID(t, pool, "alice")
	oldest := notify(t, pool, alice, "oldest")
	newest := notify(t, pool, alice, "newest")

	s, resp := openStreamWith(t, srv, alice, byQuery(newest))
	if s == nil {
		t.Fatalf("query resume = %d", resp.StatusCode)
	}
	for _, want := range []string{oldest, newest} {
		if f := s.next(t); f.id != want {
			t.Fatalf("frame %+v, want %s", f, want)
		}
	}
	s.none(t, 300*time.Millisecond)
	s.cancel()

	for _, bad := range []string{"../x", "a b", strings.Repeat("a", 65)} {
		_, resp := openStreamWith(t, srv, alice, byQuery(bad))
		var body struct {
			Error struct {
				Code   string
				Fields map[string]string
			}
		}
		_ = json.NewDecoder(resp.Body).Decode(&body)
		if resp.StatusCode != 400 || body.Error.Code != "validation_failed" || body.Error.Fields["last_event_id"] == "" {
			t.Errorf("last_event_id %q = %d %+v", bad, resp.StatusCode, body)
		}
	}

	s, resp = openStreamWith(t, srv, alice, byQuery(zeroID))
	if s == nil {
		t.Fatalf("never-issued query id = %d", resp.StatusCode)
	}
	s.none(t, 300*time.Millisecond)
	live := notify(t, pool, alice, "live")
	if f := s.next(t); f.id != live {
		t.Fatalf("never-issued query id: frame %+v, want the live notification %s", f, live)
	}
	s.cancel()
}

func TestEventsHeaderWinsOverQuery(t *testing.T) {
	pool, _, srv := newEventServer(t)
	alice := newUserID(t, pool, "alice")
	oldest := notify(t, pool, alice, "oldest")

	s, resp := openStreamWith(t, srv, alice, func(r *http.Request) {
		byQuery("../x")(r)
		r.Header.Set("Last-Event-ID", oldest)
	})
	if s == nil {
		t.Fatalf("valid header with a malformed query = %d", resp.StatusCode)
	}
	if f := s.next(t); f.id != oldest {
		t.Fatalf("frame %+v, want the header's replay %s", f, oldest)
	}
	s.none(t, 300*time.Millisecond)
	s.cancel()

	s, resp = openStreamWith(t, srv, alice, func(r *http.Request) {
		byQuery(oldest)(r)
		r.Header.Set("Last-Event-ID", zeroID)
	})
	if s == nil {
		t.Fatalf("both valid = %d", resp.StatusCode)
	}
	s.none(t, 300*time.Millisecond)
	live := notify(t, pool, alice, "live")
	if f := s.next(t); f.id != live {
		t.Fatalf("frame %+v, want only the live notification %s", f, live)
	}
}

func TestEventsResumeReplaysALowerIDThatCommittedLate(t *testing.T) {
	pool, _, srv := newEventServer(t)
	alice := newUserID(t, pool, "alice")
	ctx := context.Background()
	slow, err := pool.Begin(ctx)
	if err != nil {
		t.Fatal(err)
	}
	defer slow.Rollback(ctx)
	if err := storage.InsertNotification(ctx, slow, storage.Notification{UserID: alice, Kind: "friend_request", Title: "slow"}); err != nil {
		t.Fatal(err)
	}
	var early string
	if err := slow.QueryRow(ctx, `SELECT id::text FROM notifications WHERE user_id = $1`, alice).Scan(&early); err != nil {
		t.Fatal(err)
	}

	s, _ := openStream(t, srv, alice, "")
	s.none(t, 300*time.Millisecond)
	late := notify(t, pool, alice, "fast")
	if f := s.next(t); f.id != late {
		t.Fatalf("frame %+v, want the committed notification %s", f, late)
	}
	s.cancel()
	<-s.closed
	if err := slow.Commit(ctx); err != nil {
		t.Fatal(err)
	}

	s, _ = openStream(t, srv, alice, late)
	for _, want := range []string{early, late} {
		if f := s.next(t); f.id != want {
			t.Fatalf("resume after %s: frame %+v, want %s", late, f, want)
		}
	}
	s.none(t, 300*time.Millisecond)
}

func TestEventsResumeReplaysOnlyTheWindow(t *testing.T) {
	pool, _, srv := newEventServer(t)
	alice := newUserID(t, pool, "alice")
	at := func(shift string) string {
		var id string
		if err := pool.QueryRow(context.Background(), `INSERT INTO notifications (id, user_id, kind, title)
			VALUES (uuidv7($2::interval), $1, 'friend_request', 'shifted') RETURNING id::text`, alice, shift).Scan(&id); err != nil {
			t.Fatal(err)
		}
		return id
	}
	at("-20 seconds")
	inside := at("-5 seconds")
	resume := notify(t, pool, alice, "resume point")

	s, _ := openStream(t, srv, alice, resume)
	for _, want := range []string{inside, resume} {
		if f := s.next(t); f.id != want {
			t.Fatalf("frame %+v, want %s", f, want)
		}
	}
	s.none(t, 300*time.Millisecond)
}

func TestEventsSendALowerIDThatCommitsLate(t *testing.T) {
	pool, _, srv := newEventServer(t)
	alice := newUserID(t, pool, "alice")
	ctx := context.Background()
	slow, err := pool.Begin(ctx)
	if err != nil {
		t.Fatal(err)
	}
	defer slow.Rollback(ctx)
	if err := storage.InsertNotification(ctx, slow, storage.Notification{UserID: alice, Kind: "friend_request", Title: "slow"}); err != nil {
		t.Fatal(err)
	}
	var early string
	if err := slow.QueryRow(ctx, `SELECT id::text FROM notifications WHERE user_id = $1`, alice).Scan(&early); err != nil {
		t.Fatal(err)
	}

	s, _ := openStream(t, srv, alice, "")
	s.none(t, 300*time.Millisecond)
	if late := notify(t, pool, alice, "fast"); s.next(t).id != late {
		t.Fatalf("want the committed notification %s first", late)
	}
	if err := slow.Commit(ctx); err != nil {
		t.Fatal(err)
	}
	if f := s.next(t); f.id != early {
		t.Fatalf("frame %+v, want the late-committed notification %s", f, early)
	}
	s.none(t, 300*time.Millisecond)
}

func TestEventsLiveOnlyWithoutLastEventID(t *testing.T) {
	pool, _, srv := newEventServer(t)
	alice, bob := newUserID(t, pool, "alice"), newUserID(t, pool, "bob")
	notify(t, pool, alice, "before connecting")

	s, _ := openStream(t, srv, alice, "")
	s.none(t, 300*time.Millisecond)
	notify(t, pool, bob, "someone else's")
	live := notify(t, pool, alice, "live")
	if f := s.next(t); f.id != live {
		t.Fatalf("first frame %+v, want the live notification %s", f, live)
	}
}

func TestEventsForeignLastEventIDStartsLive(t *testing.T) {
	pool, _, srv := newEventServer(t)
	alice := newUserID(t, pool, "alice")
	notify(t, pool, alice, "before connecting")

	s, resp := openStream(t, srv, alice, strings.Repeat("ab", 32))
	if s == nil {
		t.Fatalf("contract-valid foreign id = %d", resp.StatusCode)
	}
	s.none(t, 300*time.Millisecond)
	live := notify(t, pool, alice, "live")
	if f := s.next(t); f.id != live {
		t.Fatalf("first frame %+v, want the live notification %s", f, live)
	}
}

func TestEventsRejects(t *testing.T) {
	pool, _, srv := newEventServer(t)
	alice := newUserID(t, pool, "alice")

	for _, bad := range []string{"../x", "a b", strings.Repeat("a", 65)} {
		if _, resp := openStream(t, srv, alice, bad); resp.StatusCode != 400 {
			t.Errorf("Last-Event-ID %q = %d", bad, resp.StatusCode)
		}
	}
	for range maxStreamsPerUser {
		if s, resp := openStream(t, srv, alice, ""); s == nil {
			t.Fatalf("stream refused early: %d", resp.StatusCode)
		}
	}
	_, resp := openStream(t, srv, alice, "")
	if resp.StatusCode != 429 || resp.Header.Get("Retry-After") == "" {
		t.Fatalf("stream over the cap = %d", resp.StatusCode)
	}
	if _, resp := openStream(t, srv, newUserID(t, pool, "bob"), ""); resp.StatusCode != 200 {
		t.Fatalf("cap is not per user: %d", resp.StatusCode)
	}
}

func TestEventsHubReconnects(t *testing.T) {
	pool, _, srv := newEventServer(t)
	alice := newUserID(t, pool, "alice")
	s, _ := openStream(t, srv, alice, "")

	if _, err := pool.Exec(context.Background(), `SELECT pg_terminate_backend(pid) FROM pg_stat_activity
		WHERE datname = current_database() AND query = 'LISTEN `+notifyChannel+`'`); err != nil {
		t.Fatal(err)
	}
	// Inserted while the listener may be down: the re-read on reconnect must still deliver it.
	missed := notify(t, pool, alice, "while reconnecting")
	if f := s.next(t); f.id != missed {
		t.Fatalf("after reconnect got %+v, want %s", f, missed)
	}
	waitListening(t, pool)
	live := notify(t, pool, alice, "after reconnect")
	if f := s.next(t); f.id != live {
		t.Fatalf("got %+v, want %s", f, live)
	}
}

func TestEventsCloseEndsStreams(t *testing.T) {
	pool, hub, srv := newEventServer(t)
	s, _ := openStream(t, srv, newUserID(t, pool, "alice"), "")
	hub.close()
	select {
	case <-s.closed:
	case <-time.After(2 * time.Second):
		t.Fatal("stream still open after hub.close")
	}
}

func TestEventsSessionCheckIsCached(t *testing.T) {
	var checks atomic.Int32
	pool, _, srv := newEventServer(t, func(h *eventHub) {
		h.sessionAuth = func(ctx context.Context, token string) (string, string, error) {
			checks.Add(1)
			return userIDAuth(ctx, token)
		}
	})
	alice := newUserID(t, pool, "alice")
	s, _ := openStream(t, srv, alice, "")
	if n := checks.Load(); n != 1 {
		t.Fatalf("session checked %d times at open, want 1", n)
	}
	for range 5 {
		live := notify(t, pool, alice, "live")
		if f := s.next(t); f.id != live {
			t.Fatalf("frame %+v, want %s", f, live)
		}
	}
	if n := checks.Load(); n != 1 {
		t.Fatalf("session re-checked %d times within one interval", n-1)
	}
}

func TestEventsEndWhenSessionEnds(t *testing.T) {
	var revoked atomic.Bool
	pool, _, srv := newEventServer(t, func(h *eventHub) {
		h.recheck = 50 * time.Millisecond
		h.sessionAuth = func(ctx context.Context, token string) (string, string, error) {
			if revoked.Load() {
				return "", "", api.ErrUnauthenticated
			}
			return userIDAuth(ctx, token)
		}
	})
	s, _ := openStream(t, srv, newUserID(t, pool, "alice"), "")
	select {
	case <-s.closed:
		t.Fatal("stream ended while the session was valid")
	case <-time.After(300 * time.Millisecond):
	}
	revoked.Store(true)
	select {
	case <-s.closed:
	case <-time.After(2 * time.Second):
		t.Fatal("stream outlived its session")
	}
}

// A revoke that commits after the middleware's check but before the stream registers finds no
// stream to end, so the stream must see the revocation itself.
func TestEventsRevokeBeforeRegisterEndsStream(t *testing.T) {
	var revoked atomic.Bool
	pool, _, srv := newEventServer(t, func(h *eventHub) {
		h.sessionAuth = func(ctx context.Context, token string) (string, string, error) {
			if revoked.Load() {
				return "", "", api.ErrUnauthenticated
			}
			return userIDAuth(ctx, token)
		}
		h.beforeSubscribe = func(userID, sessionID string) {
			revoked.Store(true)
			h.endSessions(userID, []string{sessionID})
		}
	})
	alice := newUserID(t, pool, "alice")
	s, resp := openStream(t, srv, alice, "")
	if s != nil {
		notify(t, pool, alice, "after revoke")
		select {
		case f := <-s.frames:
			t.Fatalf("revoked session's stream delivered %+v", f)
		case <-s.closed:
			t.Fatal("revoked session's stream opened with 200")
		case <-time.After(time.Second):
			t.Fatal("revoked session's stream still open after 1s")
		}
	}
	if resp.StatusCode != http.StatusUnauthorized {
		t.Fatalf("revoked session's stream = %d, want 401", resp.StatusCode)
	}
}

func TestEventsUnverifiableSessionFailsClosed(t *testing.T) {
	pool, _, srv := newEventServer(t, func(h *eventHub) {
		h.sessionAuth = func(context.Context, string) (string, string, error) {
			return "", "", errors.New("auth: find session: connection refused")
		}
	})
	_, resp := openStream(t, srv, newUserID(t, pool, "alice"), "")
	if resp.StatusCode != http.StatusInternalServerError {
		t.Fatalf("stream with an unverifiable session = %d, want 500", resp.StatusCode)
	}
}

func TestEventsGlobalStreamCap(t *testing.T) {
	pool, _, srv := newEventServer(t, func(h *eventHub) { h.maxStreams = 2 })
	alice, bob, carol := newUserID(t, pool, "alice"), newUserID(t, pool, "bob"), newUserID(t, pool, "carol")
	first, _ := openStream(t, srv, alice, "")
	if s, resp := openStream(t, srv, bob, ""); s == nil {
		t.Fatalf("second stream = %d", resp.StatusCode)
	}
	if _, resp := openStream(t, srv, carol, ""); resp.StatusCode != 429 || resp.Header.Get("Retry-After") == "" {
		t.Fatalf("stream over the global cap = %d", resp.StatusCode)
	}
	first.cancel()
	<-first.closed
	for deadline := time.Now().Add(2 * time.Second); ; time.Sleep(20 * time.Millisecond) {
		if s, _ := openStream(t, srv, carol, ""); s != nil {
			break
		}
		if time.Now().After(deadline) {
			t.Fatal("a closed stream never freed its slot")
		}
	}
}

// ipCapServer serves the stream with a per-IP cap of 2 behind a proxy trusted at 10.0.0.0/8.
// X-Test-Remote-Addr sets RemoteAddr; ended receives once per finished request.
func ipCapServer(t *testing.T) (pool *pgxpool.Pool, srv *httptest.Server, ended chan struct{}) {
	t.Helper()
	pool = storagetest.NewDB(t)
	hub := newEventHub(pool)
	hub.sessionAuth = userIDAuth
	hub.maxPerIP = 2
	d := testDeps()
	d.pool, d.sessionAuth = pool, userIDAuth
	d.trustedProxies = []netip.Prefix{netip.MustParsePrefix("10.0.0.0/8")}
	h := newTestHandler(t, d, []api.Route{hub.route()})
	ended = make(chan struct{}, 16)
	srv = httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		r.RemoteAddr = r.Header.Get("X-Test-Remote-Addr")
		h.ServeHTTP(w, r)
		ended <- struct{}{}
	}))
	t.Cleanup(func() { hub.close(); srv.Close() })
	return pool, srv, ended
}

func from(remote, forwardedFor string) func(*http.Request) {
	return func(r *http.Request) {
		r.Header.Set("X-Test-Remote-Addr", remote)
		if forwardedFor != "" {
			r.Header.Set("X-Forwarded-For", forwardedFor)
		}
	}
}

func TestEventsPerIPStreamCap(t *testing.T) {
	pool, srv, _ := ipCapServer(t)
	alice, bob, carol := newUserID(t, pool, "alice"), newUserID(t, pool, "bob"), newUserID(t, pool, "carol")
	for _, user := range []string{alice, bob} {
		if s, resp := openStreamWith(t, srv, user, from("192.0.2.1:1000", "")); s == nil {
			t.Fatalf("stream under the IP cap = %d", resp.StatusCode)
		}
	}
	if _, resp := openStreamWith(t, srv, bob, from("192.0.2.1:1001", "")); resp.StatusCode != 429 || resp.Header.Get("Retry-After") == "" {
		t.Fatalf("stream over the IP cap = %d, want 429", resp.StatusCode)
	}
	if s, resp := openStreamWith(t, srv, carol, from("192.0.2.2:1000", "")); s == nil {
		t.Fatalf("stream from another IP = %d", resp.StatusCode)
	}
}

func TestEventsPerIPSlotFreedOnClose(t *testing.T) {
	pool, srv, ended := ipCapServer(t)
	alice, bob, carol := newUserID(t, pool, "alice"), newUserID(t, pool, "bob"), newUserID(t, pool, "carol")
	ip := from("192.0.2.1:1000", "")
	first, _ := openStreamWith(t, srv, alice, ip)
	if s, resp := openStreamWith(t, srv, bob, ip); s == nil {
		t.Fatalf("second stream = %d", resp.StatusCode)
	}
	if _, resp := openStreamWith(t, srv, carol, ip); resp.StatusCode != 429 {
		t.Fatalf("stream over the IP cap = %d, want 429", resp.StatusCode)
	}
	first.cancel()
	for range 2 { // the refused request and the closed stream
		select {
		case <-ended:
		case <-time.After(5 * time.Second):
			t.Fatal("closed stream's handler never returned")
		}
	}
	if s, resp := openStreamWith(t, srv, carol, ip); s == nil {
		t.Fatalf("stream after one closed = %d, want 200", resp.StatusCode)
	}
}

func TestEventsPerIPCapCountsClientBehindTrustedProxy(t *testing.T) {
	pool, srv, _ := ipCapServer(t)
	alice, bob, carol := newUserID(t, pool, "alice"), newUserID(t, pool, "bob"), newUserID(t, pool, "carol")
	const proxy = "10.0.0.2:5000"
	for _, user := range []string{alice, bob} {
		if s, resp := openStreamWith(t, srv, user, from(proxy, "203.0.113.1")); s == nil {
			t.Fatalf("stream under the IP cap = %d", resp.StatusCode)
		}
	}
	if _, resp := openStreamWith(t, srv, carol, from(proxy, "203.0.113.1")); resp.StatusCode != 429 {
		t.Fatalf("client over its cap behind the proxy = %d, want 429", resp.StatusCode)
	}
	for _, user := range []string{alice, carol} {
		if s, resp := openStreamWith(t, srv, user, from(proxy, "203.0.113.2")); s == nil {
			t.Fatalf("another client behind the same proxy = %d, want 200", resp.StatusCode)
		}
	}
}

func TestEventsClientAbortDuringAuthIsNotAnError(t *testing.T) {
	var logs bytes.Buffer
	defer func(old *slog.Logger) { slog.SetDefault(old) }(slog.Default())
	slog.SetDefault(slog.New(slog.NewJSONHandler(&logs, nil)))

	d := testDeps()
	d.sessionAuth = func(ctx context.Context, _ string) (string, string, error) {
		return "", "", fmt.Errorf("auth: find session: %w", ctx.Err())
	}
	h := newTestHandler(t, d, []api.Route{{Pattern: "GET /events", Auth: api.Session, Handler: whoami}})
	ctx, cancel := context.WithCancel(context.Background())
	cancel()
	req := httptest.NewRequest("GET", "/api/events", nil).WithContext(ctx)
	req.Header.Set("Authorization", "Bearer "+sessionToken)
	rec := httptest.NewRecorder()
	h.ServeHTTP(rec, req)
	if rec.Code != 499 || strings.Contains(logs.String(), `"level":"ERROR"`) {
		t.Fatalf("status %d, log %s", rec.Code, logs.String())
	}
}

func TestEventsStalledClientEndsAtWriteDeadline(t *testing.T) {
	var logs bytes.Buffer
	defer func(old *slog.Logger) { slog.SetDefault(old) }(slog.Default())
	slog.SetDefault(slog.New(slog.NewJSONHandler(&logs, nil)))

	pool := storagetest.NewDB(t)
	hub := newEventHub(pool)
	hub.sessionAuth = userIDAuth
	hub.writeTimeout = 200 * time.Millisecond
	returned := make(chan struct{})
	srv := httptest.NewUnstartedServer(dbHandler(t, pool, []api.Route{{Pattern: "GET /events", Auth: api.Session,
		Handler: func(w http.ResponseWriter, r *http.Request) { hub.serveEvents(w, r); close(returned) }}}))
	// Small socket buffers make a short replay enough to block the server in Write.
	srv.Config.ConnState = func(c net.Conn, s http.ConnState) {
		if s == http.StateNew {
			_ = c.(*net.TCPConn).SetWriteBuffer(4 << 10)
		}
	}
	srv.Start()
	t.Cleanup(srv.Close)

	alice := newUserID(t, pool, "alice")
	first := notify(t, pool, alice, "first")
	if _, err := pool.Exec(context.Background(), `INSERT INTO notifications (user_id, kind, title, body)
		SELECT $1, 'friend_request', 'bulk', repeat('x', 2000) FROM generate_series(1, 300)`, alice); err != nil {
		t.Fatal(err)
	}

	conn, err := net.Dial("tcp", srv.Listener.Addr().String())
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { conn.Close() })
	if err := conn.(*net.TCPConn).SetReadBuffer(4 << 10); err != nil {
		t.Fatal(err)
	}
	if _, err := fmt.Fprintf(conn, "GET /api/events HTTP/1.1\r\nHost: test\r\nAuthorization: Bearer %s\r\nLast-Event-ID: %s\r\n\r\n", alice, first); err != nil {
		t.Fatal(err)
	}

	select {
	case <-returned:
	case <-time.After(5 * time.Second):
		t.Fatal("stream still blocked in Write 5s after its client stopped reading")
	}
	hub.mu.Lock()
	total := hub.total
	hub.mu.Unlock()
	if total != 0 {
		t.Fatalf("%d stream slots still held", total)
	}
	srv.Close()
	if strings.Contains(logs.String(), `"level":"ERROR"`) {
		t.Fatalf("stalled client logged an error: %s", logs.String())
	}
}

func TestEventsListenConnTurnsJITOff(t *testing.T) {
	pool := storagetest.NewEmptyDB(t)
	ctx := context.Background()
	conn, err := listenConn(ctx, pool)
	if err != nil {
		t.Fatal(err)
	}
	defer conn.Close(ctx)
	var got string
	if err := conn.QueryRow(ctx, "SHOW jit").Scan(&got); err != nil {
		t.Fatal(err)
	}
	if got != "off" {
		t.Fatalf("SHOW jit = %q, want off", got)
	}
}
