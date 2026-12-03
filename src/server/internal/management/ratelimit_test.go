package management

import (
	"fmt"
	"net/http"
	"net/http/httptest"
	"testing"
	"time"

	"github.com/asia-hokak/token-splitwise/server/internal/management/api"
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
