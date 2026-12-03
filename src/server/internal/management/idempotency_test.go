package management

import (
	"context"
	"net/http"
	"net/http/httptest"
	"strings"
	"sync/atomic"
	"testing"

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
	release := make(chan struct{})
	block := false
	d := testDeps()
	d.pool = pool
	d.sessionAuth = func(context.Context, string) (string, string, error) { return userID, "s", nil }
	h := newTestHandler(t, d, []api.Route{
		{Pattern: "POST /groups", Auth: api.Session, Idempotent: true, Handler: func(w http.ResponseWriter, r *http.Request) {
			n := calls.Add(1)
			if block {
				<-release
			}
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

	t.Run("same key different request is 422", func(t *testing.T) {
		rec := post("key-replay-1", `{"name":"b"}`)
		if rec.Code != 422 || errorCode(t, rec) != "idempotency_conflict" || calls.Load() != 1 {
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

	t.Run("in flight is 409", func(t *testing.T) {
		calls.Store(0)
		block = true
		done := make(chan *httptest.ResponseRecorder)
		go func() { done <- post("key-inflight-1", `{}`) }()
		for calls.Load() == 0 {
			select {
			case <-done:
				t.Fatal("first request finished early")
			default:
			}
		}
		rec := post("key-inflight-1", `{}`)
		close(release)
		if first := <-done; first.Code != 201 {
			t.Fatalf("first = %d", first.Code)
		}
		block = false
		if rec.Code != 409 || errorCode(t, rec) != "conflict" || calls.Load() != 1 {
			t.Fatalf("concurrent duplicate: status=%d calls=%d", rec.Code, calls.Load())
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
