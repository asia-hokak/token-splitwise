package management

import (
	"context"
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"strings"
	"sync"
	"sync/atomic"
	"testing"
	"time"

	"github.com/jackc/pgx/v5/pgxpool"

	"github.com/asia-hokak/token-splitwise/server/internal/management/api"
	"github.com/asia-hokak/token-splitwise/server/internal/storage/storagetest"
)

func TestIdempotency(t *testing.T) {
	pool := storagetest.NewDB(t)
	ctx := context.Background()
	var userID string
	if err := pool.QueryRow(ctx, `INSERT INTO users (handle, display_name, password_hash)
		VALUES ('idem_user', 'Idem', 'synthetic-hash') RETURNING id::text`).Scan(&userID); err != nil {
		t.Fatal(err)
	}

	var calls atomic.Int32
	status := http.StatusCreated
	d := testDeps()
	d.pool = pool
	d.sessionAuth = func(context.Context, string) (string, string, error) { return userID, "s", nil }
	h := newTestHandler(t, d, []api.Route{
		{Pattern: "POST /groups", Auth: api.Session, Idempotent: true, Handler: func(w http.ResponseWriter, r *http.Request) {
			n := calls.Add(1)
			if status == http.StatusNoContent {
				w.WriteHeader(status)
				return
			}
			api.WriteJSON(w, status, map[string]any{"call": n})
		}},
	})
	post := func(key, body string) *httptest.ResponseRecorder {
		req := httptest.NewRequest("POST", "/api/groups", strings.NewReader(body))
		req.Header.Set("Authorization", "Bearer "+sessionToken)
		if key != "" {
			req.Header.Set("Idempotency-Key", key)
		}
		rec := httptest.NewRecorder()
		h.ServeHTTP(rec, req)
		return rec
	}

	t.Run("replay returns the stored response", func(t *testing.T) {
		first := post("key-replay-1", `{"name":"a"}`)
		second := post("key-replay-1", `{"name":"a"}`)
		if first.Code != 201 || second.Code != 201 || calls.Load() != 1 {
			t.Fatalf("first=%d second=%d calls=%d", first.Code, second.Code, calls.Load())
		}
		if strings.TrimSpace(second.Body.String()) != `{"call": 1}` && strings.TrimSpace(second.Body.String()) != `{"call":1}` {
			t.Fatalf("replayed body = %q", second.Body)
		}
		if second.Header().Get("Idempotent-Replayed") != "true" {
			t.Error("replay not marked")
		}
	})

	t.Run("same key different body is 409", func(t *testing.T) {
		rec := post("key-replay-1", `{"name":"b"}`)
		if rec.Code != 409 || errorCode(t, rec) != "idempotency_conflict" || calls.Load() != 1 {
			t.Fatalf("status=%d calls=%d %s", rec.Code, calls.Load(), rec.Body)
		}
	})

	t.Run("non-2xx is not stored", func(t *testing.T) {
		calls.Store(0)
		status = http.StatusConflict
		post("key-retry-1", `{}`)
		status = http.StatusCreated
		rec := post("key-retry-1", `{}`)
		if rec.Code != 201 || calls.Load() != 2 {
			t.Fatalf("retry after failure: status=%d calls=%d", rec.Code, calls.Load())
		}
	})

	t.Run("bodyless 2xx replays without a body", func(t *testing.T) {
		calls.Store(0)
		status = http.StatusNoContent
		defer func() { status = http.StatusCreated }()
		post("key-nobody-1", ``)
		rec := post("key-nobody-1", ``)
		if rec.Code != 204 || rec.Body.Len() != 0 || calls.Load() != 1 {
			t.Fatalf("status=%d body=%q calls=%d", rec.Code, rec.Body, calls.Load())
		}
	})

	t.Run("expired key is replaced", func(t *testing.T) {
		calls.Store(0)
		post("key-expiry-1", `{}`)
		if _, err := pool.Exec(ctx, `UPDATE idempotency_keys SET created_at = now() - interval '25 hours'
			WHERE key = 'key-expiry-1'`); err != nil {
			t.Fatal(err)
		}
		if rec := post("key-expiry-1", `{"different":true}`); rec.Code != 201 || calls.Load() != 2 {
			t.Fatalf("expired key: status=%d calls=%d", rec.Code, calls.Load())
		}
	})

	t.Run("invalid key is 400 and no key runs normally", func(t *testing.T) {
		calls.Store(0)
		for _, k := range []string{"short", strings.Repeat("k", 129), "has space"} {
			if rec := post(k, `{}`); rec.Code != 400 {
				t.Errorf("key %q: status %d", k, rec.Code)
			}
		}
		post("", `{}`)
		post("", `{}`)
		if calls.Load() != 2 {
			t.Fatalf("calls = %d", calls.Load())
		}
	})
}

func idempotentPost(t *testing.T, pool *pgxpool.Pool, userID string, handler http.HandlerFunc) func(key, body string) *httptest.ResponseRecorder {
	t.Helper()
	post := idempotentPostCtx(t, pool, userID, handler)
	return func(key, body string) *httptest.ResponseRecorder { return post(context.Background(), key, body) }
}

func idempotentPostCtx(t *testing.T, pool *pgxpool.Pool, userID string, handler http.HandlerFunc) func(ctx context.Context, key, body string) *httptest.ResponseRecorder {
	t.Helper()
	d := testDeps()
	d.pool = pool
	d.sessionAuth = func(context.Context, string) (string, string, error) { return userID, "s", nil }
	h := newTestHandler(t, d, []api.Route{{Pattern: "POST /groups", Auth: api.Session, Idempotent: true, Handler: handler}})
	return func(ctx context.Context, key, body string) *httptest.ResponseRecorder {
		req := httptest.NewRequestWithContext(ctx, "POST", "/api/groups", strings.NewReader(body))
		req.Header.Set("Authorization", "Bearer "+sessionToken)
		req.Header.Set("Idempotency-Key", key)
		rec := httptest.NewRecorder()
		h.ServeHTTP(rec, req)
		return rec
	}
}

func callOf(t *testing.T, rec *httptest.ResponseRecorder) float64 {
	t.Helper()
	var body struct{ Call float64 }
	if err := json.Unmarshal(rec.Body.Bytes(), &body); err != nil {
		t.Fatalf("body %q: %v", rec.Body, err)
	}
	return body.Call
}

func concurrently(n int, f func() *httptest.ResponseRecorder) []*httptest.ResponseRecorder {
	out := make([]*httptest.ResponseRecorder, n)
	var wg sync.WaitGroup
	for i := range n {
		wg.Go(func() { out[i] = f() })
	}
	wg.Wait()
	return out
}

func TestIdempotencyConcurrentDuplicatesReplay(t *testing.T) {
	pool := storagetest.NewDB(t)
	var calls atomic.Int32
	post := idempotentPost(t, pool, newUserID(t, pool, "idem_user"), func(w http.ResponseWriter, r *http.Request) {
		n := calls.Add(1)
		time.Sleep(100 * time.Millisecond)
		api.WriteJSON(w, http.StatusCreated, map[string]any{"call": n})
	})
	recs := concurrently(1+maxIdempotencyWaiters, func() *httptest.ResponseRecorder { return post("key-concurrent", `{"name":"a"}`) })
	for _, rec := range recs {
		if rec.Code != 201 || callOf(t, rec) != 1 {
			t.Errorf("duplicate = %d %s", rec.Code, rec.Body)
		}
	}
	if calls.Load() != 1 {
		t.Fatalf("handler ran %d times", calls.Load())
	}
}

func TestIdempotencyFailedHolderReleasesClaim(t *testing.T) {
	pool := storagetest.NewDB(t)
	var calls atomic.Int32
	post := idempotentPost(t, pool, newUserID(t, pool, "idem_user"), func(w http.ResponseWriter, r *http.Request) {
		n := calls.Add(1)
		time.Sleep(100 * time.Millisecond)
		if n == 1 {
			api.Error(w, http.StatusInternalServerError, "internal", "first attempt fails")
			return
		}
		api.WriteJSON(w, http.StatusCreated, map[string]any{"call": n})
	})
	var failed, created int
	for _, rec := range concurrently(1+maxIdempotencyWaiters, func() *httptest.ResponseRecorder { return post("key-fail-first", `{}`) }) {
		switch {
		case rec.Code == 500:
			failed++
		case rec.Code == 201 && callOf(t, rec) == 2:
			created++
		default:
			t.Errorf("unexpected %d %s", rec.Code, rec.Body)
		}
	}
	if failed != 1 || created != maxIdempotencyWaiters || calls.Load() != 2 {
		t.Fatalf("failed=%d created=%d calls=%d", failed, created, calls.Load())
	}
}

func TestIdempotencyStaleClaim(t *testing.T) {
	pool := storagetest.NewDB(t)
	userID := newUserID(t, pool, "idem_user")
	var calls atomic.Int32
	post := idempotentPost(t, pool, userID, func(w http.ResponseWriter, r *http.Request) {
		calls.Add(1)
		api.WriteJSON(w, http.StatusCreated, map[string]any{"ok": true})
	})
	seed := func(key string, age time.Duration) {
		t.Helper()
		if _, err := pool.Exec(context.Background(), `INSERT INTO idempotency_keys (user_id, key, request_hash, created_at)
			VALUES ($1, $2, $3, now() - make_interval(secs => $4))`,
			userID, key, requestHash("POST", "/api/groups", []byte(`{}`)), age.Seconds()); err != nil {
			t.Fatal(err)
		}
	}

	seed("key-abandoned", 2*idempotencyStale)
	if rec := post("key-abandoned", `{}`); rec.Code != 201 || calls.Load() != 1 {
		t.Fatalf("stale claim not taken over: %d calls=%d", rec.Code, calls.Load())
	}
	if rec := post("key-abandoned", `{}`); rec.Code != 201 || calls.Load() != 1 {
		t.Fatalf("taken-over claim not stored for replay: %d calls=%d", rec.Code, calls.Load())
	}

	calls.Store(0)
	seed("key-abandoned-race", 2*idempotencyStale)
	for _, rec := range concurrently(1+maxIdempotencyWaiters, func() *httptest.ResponseRecorder { return post("key-abandoned-race", `{}`) }) {
		if rec.Code != 201 {
			t.Errorf("concurrent takeover = %d %s", rec.Code, rec.Body)
		}
	}
	if calls.Load() != 1 {
		t.Fatalf("stale claim taken over %d times", calls.Load())
	}

	defer func(old time.Duration) { idempotencyWait = old }(idempotencyWait)
	idempotencyWait = 300 * time.Millisecond
	seed("key-holder-gone", 0)
	start := time.Now()
	rec := post("key-holder-gone", `{}`)
	if rec.Code != 409 || errorCode(t, rec) != "conflict" || time.Since(start) > 2*time.Second || calls.Load() != 1 {
		t.Fatalf("fresh in-flight claim: %d after %v, calls=%d", rec.Code, time.Since(start), calls.Load())
	}
	assertError(t, "fresh in-flight claim", rec, 409, "conflict",
		"Your earlier attempt is still being processed. Wait a few seconds, then check before trying again.")
}

func TestIdempotencyKeyIsScopedToCaller(t *testing.T) {
	pool := storagetest.NewDB(t)
	var calls atomic.Int32
	handler := func(w http.ResponseWriter, r *http.Request) {
		api.WriteJSON(w, http.StatusCreated, map[string]any{"call": calls.Add(1)})
	}
	alice := idempotentPost(t, pool, newUserID(t, pool, "idem_alice"), handler)
	bob := idempotentPost(t, pool, newUserID(t, pool, "idem_bob"), handler)

	if rec := alice("key-shared-1", `{"name":"a"}`); rec.Code != 201 || callOf(t, rec) != 1 {
		t.Fatalf("alice = %d %s", rec.Code, rec.Body)
	}
	if rec := bob("key-shared-1", `{"name":"a"}`); rec.Code != 201 || callOf(t, rec) != 2 || rec.Header().Get("Idempotent-Replayed") != "" {
		t.Fatalf("bob got alice's response: %d %s", rec.Code, rec.Body)
	}
	if rec := bob("key-shared-1", `{"name":"b"}`); rec.Code != 409 || errorCode(t, rec) != "idempotency_conflict" {
		t.Fatalf("bob's own key reused with another body = %d %s", rec.Code, rec.Body)
	}
}

func TestIdempotencyCapsWaitingRetriesPerUser(t *testing.T) {
	pool := storagetest.NewDB(t)
	gates := map[string]chan struct{}{"key-cap-1": make(chan struct{}), "key-cap-bob": make(chan struct{}), "key-cap-2": make(chan struct{})}
	entered, stop := make(chan struct{}, len(gates)), make(chan struct{})
	t.Cleanup(func() { close(stop) })
	var calls atomic.Int32
	handler := func(w http.ResponseWriter, r *http.Request) {
		n := calls.Add(1)
		entered <- struct{}{}
		select {
		case <-gates[r.Header.Get("Idempotency-Key")]:
		case <-stop:
		}
		api.WriteJSON(w, http.StatusCreated, map[string]any{"call": n})
	}
	aliceID, bobID := newUserID(t, pool, "idem_alice"), newUserID(t, pool, "idem_bob")
	alice, bob := idempotentPostCtx(t, pool, aliceID, handler), idempotentPostCtx(t, pool, bobID, handler)
	start := func(n int, post func(context.Context, string, string) *httptest.ResponseRecorder, ctx context.Context, key string) chan *httptest.ResponseRecorder {
		out := make(chan *httptest.ResponseRecorder, n)
		for range n {
			go func() { out <- post(ctx, key, `{}`) }()
		}
		return out
	}
	inFlight := func(post func(context.Context, string, string) *httptest.ResponseRecorder, key string) chan *httptest.ResponseRecorder {
		holder := start(1, post, context.Background(), key)
		<-entered
		return holder
	}
	stillWaiting := func(name string, out chan *httptest.ResponseRecorder) {
		t.Helper()
		select {
		case rec := <-out:
			t.Fatalf("%s: a waiting retry returned %d %s", name, rec.Code, rec.Body)
		case <-time.After(300 * time.Millisecond):
		}
	}
	collect := func(name string, n int, out chan *httptest.ResponseRecorder) {
		t.Helper()
		for range n {
			if rec := <-out; rec.Code != 201 {
				t.Errorf("%s = %d %s, want 201", name, rec.Code, rec.Body)
			}
		}
	}

	aliceHolder := inFlight(alice, "key-cap-1")
	aliceRetries := start(5, alice, context.Background(), "key-cap-1")
	select {
	case rec := <-aliceRetries:
		if rec.Code != 409 || errorCode(t, rec) != "conflict" {
			t.Fatalf("fifth waiting retry = %d %s, want 409 conflict", rec.Code, rec.Body)
		}
		assertError(t, "fifth waiting retry", rec, 409, "conflict",
			"Too many of your attempts are waiting for earlier ones to finish. Wait a few seconds, then check before trying again.")
	case <-time.After(3 * time.Second):
		t.Fatal("five retries are waiting; the fifth was not refused")
	}
	stillWaiting("alice", aliceRetries)

	bobHolder := inFlight(bob, "key-cap-bob")
	bobRetry := start(1, bob, context.Background(), "key-cap-bob")
	stillWaiting("bob, while alice has 4 waiting", bobRetry)
	close(gates["key-cap-bob"])
	collect("bob", 1, bobHolder)
	collect("bob's retry", 1, bobRetry)

	close(gates["key-cap-1"])
	collect("alice", 1, aliceHolder)
	collect("alice's retries", 4, aliceRetries)

	aliceHolder = inFlight(alice, "key-cap-2")
	ctx, cancel := context.WithCancel(context.Background())
	cancelled := start(4, alice, ctx, "key-cap-2")
	stillWaiting("alice after the first retries were replayed", cancelled)
	cancel()
	for range 4 {
		<-cancelled
	}
	aliceRetries = start(4, alice, context.Background(), "key-cap-2")
	stillWaiting("alice after cancelled retries", aliceRetries)
	close(gates["key-cap-2"])
	collect("alice", 1, aliceHolder)
	collect("alice's retries", 4, aliceRetries)
	if calls.Load() != 3 {
		t.Fatalf("handler ran %d times, want 3", calls.Load())
	}
	idempotencyWaiters.mu.Lock()
	defer idempotencyWaiters.mu.Unlock()
	for _, id := range []string{aliceID, bobID} {
		if n, ok := idempotencyWaiters.n[id]; ok {
			t.Errorf("waiter count for %s left at %d after every retry finished", id, n)
		}
	}
}
