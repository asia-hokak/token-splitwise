package management

import (
	"context"
	"fmt"
	"net/http"
	"net/http/httptest"
	"net/netip"
	"sync/atomic"
	"testing"
	"time"

	"github.com/asia-hokak/token-splitwise/server/internal/management/api"
	"github.com/asia-hokak/token-splitwise/server/internal/storage/storagetest"
)

func TestRateLimitMiddleware(t *testing.T) {
	d := testDeps()
	d.limiters[api.LoginIPLimit] = api.NewLimiter(2, time.Minute)
	h := newTestHandler(t, d, []api.Route{
		{Pattern: "POST /auth/login", Auth: api.Public, RateLimit: api.LoginIPLimit, Handler: whoami},
	})
	login := func(remote, forwarded string) *httptest.ResponseRecorder {
		req := httptest.NewRequest("POST", "/api/auth/login", nil)
		req.RemoteAddr = remote
		if forwarded != "" {
			req.Header.Set("X-Forwarded-For", forwarded)
		}
		rec := httptest.NewRecorder()
		h.ServeHTTP(rec, req)
		return rec
	}
	login("192.0.2.1:1000", "")
	login("192.0.2.1:1001", "198.51.100.1")
	rec := login("192.0.2.1:1002", "198.51.100.2")
	if rec.Code != http.StatusTooManyRequests || errorCode(t, rec) != "rate_limited" || rec.Header().Get("Retry-After") != "30" {
		t.Fatalf("3rd login = %d %s Retry-After=%q", rec.Code, rec.Body, rec.Header().Get("Retry-After"))
	}
	if rec := login("192.0.2.2:1000", ""); rec.Code != 200 {
		t.Fatalf("other IP limited: %d", rec.Code)
	}
}

func TestRateLimitKeysClientsBehindTrustedProxy(t *testing.T) {
	d := testDeps()
	d.trustedProxies = []netip.Prefix{netip.MustParsePrefix("10.0.0.0/8")}
	d.limiters[api.LoginIPLimit] = api.NewLimiter(2, time.Minute)
	h := newTestHandler(t, d, []api.Route{
		{Pattern: "POST /auth/login", Auth: api.Public, RateLimit: api.LoginIPLimit, Handler: whoami},
	})
	login := func(client string) int {
		req := httptest.NewRequest("POST", "/api/auth/login", nil)
		req.RemoteAddr = "10.0.0.2:5000"
		req.Header.Set("X-Forwarded-For", client)
		rec := httptest.NewRecorder()
		h.ServeHTTP(rec, req)
		return rec.Code
	}
	login("203.0.113.1")
	login("203.0.113.1")
	if code := login("203.0.113.1"); code != http.StatusTooManyRequests {
		t.Fatalf("3rd login from one client = %d, want 429", code)
	}
	if code := login("203.0.113.2"); code != http.StatusOK {
		t.Fatalf("another client behind the same proxy = %d, want 200", code)
	}
}

// The black-box suites register ~31 users from one IP and log each in, then expect 429
// within 50 failed logins for one handle.
func TestDefaultLimitsFitOneSharedIP(t *testing.T) {
	limits := defaultLimiters()
	perAccount := api.NewLoginLimiter()
	const ip = "127.0.0.1"
	for i := range 31 {
		handle := fmt.Sprint("user_", i)
		if ok, _ := limits[api.RegisterLimit].Allow(ip); !ok {
			t.Fatalf("registration %d limited", i)
		}
		for range 2 {
			ipOK, _ := limits[api.LoginIPLimit].Allow(ip)
			accountOK, _ := perAccount.Allow(handle + "|" + ip)
			if !ipOK || !accountOK {
				t.Fatalf("login for %s limited", handle)
			}
		}
	}
	for attempt := 1; attempt <= 50; attempt++ {
		if ok, _ := limits[api.LoginIPLimit].Allow(ip); !ok {
			t.Fatalf("per-IP backstop hit first, at attempt %d", attempt)
		}
		if ok, retry := perAccount.Allow("victim|" + ip); !ok {
			if attempt > 11 || retry < time.Second {
				t.Fatalf("429 at attempt %d with retry %v", attempt, retry)
			}
			return
		}
	}
	t.Fatal("50 failed logins for one handle were never limited")
}

func TestProxyLimitBurstAndRate(t *testing.T) {
	lim := defaultLimiters()[api.ProxyLimit]
	for i := range 600 {
		if ok, _ := lim.Allow(testUser); !ok {
			t.Fatalf("request %d of the burst limited", i+1)
		}
	}
	ok, retry := lim.Allow(testUser)
	if ok || retry <= 0 || retry > 100*time.Millisecond {
		t.Fatalf("request 601 = %v retry %v, want limited for at most 100ms (600/min)", ok, retry)
	}
}

func TestIdempotentReplaySpendsNoToken(t *testing.T) {
	pool := storagetest.NewDB(t)
	userID := newUserID(t, pool, "limited_user")
	d := testDeps()
	d.pool = pool
	d.sessionAuth = func(context.Context, string) (string, string, error) { return userID, "s", nil }
	d.limiters[api.ShareRequestLimit] = api.NewLimiter(1, time.Hour)
	var calls atomic.Int32
	h := newTestHandler(t, d, []api.Route{{Pattern: "POST /share-requests", Auth: api.Session, Idempotent: true, RateLimit: api.ShareRequestLimit,
		Handler: func(w http.ResponseWriter, r *http.Request) {
			api.WriteJSON(w, http.StatusCreated, map[string]any{"call": calls.Add(1)})
		}}})
	post := func(key string) *httptest.ResponseRecorder {
		return do(h, "POST", "/api/share-requests", withHeader("Authorization", "Bearer "+sessionToken), withHeader("Idempotency-Key", key))
	}

	for _, rec := range concurrently(1+maxIdempotencyWaiters, func() *httptest.ResponseRecorder { return post("key-first") }) {
		if rec.Code != http.StatusCreated {
			t.Fatalf("duplicate = %d %s", rec.Code, rec.Body)
		}
	}
	for range 2 {
		if rec := post("key-second"); rec.Code != http.StatusTooManyRequests {
			t.Fatalf("new key = %d %s, want 429 (and its claim released, not 409)", rec.Code, rec.Body)
		}
	}
	if calls.Load() != 1 {
		t.Fatalf("handler ran %d times", calls.Load())
	}
}

func TestFloodRoutesAreLimitedPerUser(t *testing.T) {
	pool := storagetest.NewDB(t)
	deps := testDeps()
	deps.pool = pool
	routes, _, err := wire(t.Context(), config{CredentialKey: make([]byte, 32)}, pool, deps)
	if err != nil {
		t.Fatal(err)
	}
	want := map[string]api.RateLimit{"POST /shares": api.ShareLimit, "POST /settlements": api.SettlementLimit, "POST /providers": api.ProviderLimit}
	for _, rt := range routes {
		if l, ok := want[rt.Pattern]; ok {
			if rt.RateLimit != l || perIP(l) {
				t.Errorf("%s limit = %v", rt.Pattern, rt.RateLimit)
			}
			delete(want, rt.Pattern)
		}
	}
	if len(want) > 0 {
		t.Errorf("routes not found: %v", want)
	}
}
