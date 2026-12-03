package management

import (
	"fmt"
	"net/http"
	"net/http/httptest"
	"testing"
	"time"

	"github.com/asia-hokak/token-splitwise/server/internal/management/api"
)

type fakeClock struct{ t time.Time }

func (c *fakeClock) now() time.Time { return c.t }

func TestLimiterBurstAndRefill(t *testing.T) {
	clock := &fakeClock{t: time.Unix(1_700_000_000, 0)}
	l := newLimiter(limiterPolicy{Burst: 3, Window: 3 * time.Second}, clock.now)
	for i := range 3 {
		if ok, _ := l.allow("a"); !ok {
			t.Fatalf("request %d within burst was limited", i)
		}
	}
	ok, retry := l.allow("a")
	if ok || retry <= 0 || retry > time.Second {
		t.Fatalf("4th request: ok=%v retry=%v", ok, retry)
	}
	if ok, _ := l.allow("b"); !ok {
		t.Fatal("keys are not independent")
	}
	clock.t = clock.t.Add(time.Second)
	if ok, _ := l.allow("a"); !ok {
		t.Fatal("token not refilled after 1s")
	}
}

func TestLimiterEvictsIdleKeys(t *testing.T) {
	clock := &fakeClock{t: time.Unix(1_700_000_000, 0)}
	l := newLimiter(limiterPolicy{Burst: 5, Window: time.Minute}, clock.now)
	for i := range 1000 {
		l.allow(fmt.Sprint("client-", i))
	}
	if len(l.buckets) != 1000 {
		t.Fatalf("buckets = %d", len(l.buckets))
	}
	clock.t = clock.t.Add(2 * time.Minute)
	l.allow("fresh")
	if len(l.buckets) != 1 {
		t.Fatalf("idle buckets not evicted: %d left", len(l.buckets))
	}
}

func TestLimiterBoundedKeys(t *testing.T) {
	clock := &fakeClock{t: time.Unix(1_700_000_000, 0)}
	l := newLimiter(limiterPolicy{Burst: 5, Window: time.Hour}, clock.now)
	for i := range maxLimiterKeys {
		l.allow(fmt.Sprint(i))
	}
	if ok, _ := l.allow("one-too-many"); ok {
		t.Fatal("new key admitted beyond the memory bound")
	}
	if ok, _ := l.allow("0"); !ok {
		t.Fatal("existing key refused at the bound")
	}
}

func TestRateLimitMiddleware(t *testing.T) {
	d := testDeps()
	clock := &fakeClock{t: time.Unix(1_700_000_000, 0)}
	d.limiters[api.AuthLimit] = newLimiter(limiterPolicy{Burst: 2, Window: time.Minute}, clock.now)
	h := newTestHandler(t, d, []api.Route{
		{Pattern: "POST /auth/login", Auth: api.Public, RateLimit: api.AuthLimit, Handler: whoami},
	})
	login := func(remote string, forwarded string) *httptest.ResponseRecorder {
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
	login("[2001:db8::1]:1", "")
	login("[2001:db8::2]:1", "")
	if rec := login("[2001:db8::ffff]:1", ""); rec.Code != http.StatusTooManyRequests {
		t.Fatalf("IPv6 addresses in one /64 not grouped: %d", rec.Code)
	}
}
