package api

import (
	"fmt"
	"net/http"
	"net/http/httptest"
	"testing"
	"time"
)

type fakeClock struct{ t time.Time }

func (c *fakeClock) now() time.Time { return c.t }

func TestLimiterBurstAndRefill(t *testing.T) {
	clock := &fakeClock{t: time.Unix(1_700_000_000, 0)}
	l := newBucketLimiter(3, 3*time.Second, clock.now)
	for i := range 3 {
		if ok, _ := l.Allow("a"); !ok {
			t.Fatalf("request %d within burst was limited", i)
		}
	}
	ok, retry := l.Allow("a")
	if ok || retry <= 0 || retry > time.Second {
		t.Fatalf("4th request: ok=%v retry=%v", ok, retry)
	}
	if ok, _ := l.Allow("b"); !ok {
		t.Fatal("keys are not independent")
	}
	clock.t = clock.t.Add(time.Second)
	if ok, _ := l.Allow("a"); !ok {
		t.Fatal("token not refilled after 1s")
	}
}

func TestLimiterEvictsIdleKeys(t *testing.T) {
	clock := &fakeClock{t: time.Unix(1_700_000_000, 0)}
	l := newBucketLimiter(5, time.Minute, clock.now)
	for i := range 1000 {
		l.Allow(fmt.Sprint("client-", i))
	}
	if len(l.buckets) != 1000 {
		t.Fatalf("buckets = %d", len(l.buckets))
	}
	clock.t = clock.t.Add(2 * time.Minute)
	l.Allow("fresh")
	if len(l.buckets) != 1 {
		t.Fatalf("idle buckets not evicted: %d left", len(l.buckets))
	}
}

func TestLimiterFullEvictsLeastRecentlyUsed(t *testing.T) {
	clock := &fakeClock{t: time.Unix(1_700_000_000, 0)}
	l := newBucketLimiter(1, time.Hour, clock.now)
	for i := range maxLimiterKeys {
		l.Allow(fmt.Sprint(i))
	}
	clock.t = clock.t.Add(time.Second)
	l.Allow("1") // used recently: must outlive "0"
	if ok, _ := l.Allow("fresh"); !ok {
		t.Fatal("a full limiter refused a new key")
	}
	if len(l.buckets) != maxLimiterKeys {
		t.Fatalf("buckets = %d, want the bound %d", len(l.buckets), maxLimiterKeys)
	}
	if _, kept := l.buckets["0"]; kept {
		t.Error("least recently used key was not the one evicted")
	}
	if ok, _ := l.Allow("1"); ok {
		t.Error("a recently used key lost its bucket")
	}
}

func TestClientIP(t *testing.T) {
	tests := map[string]string{
		"192.0.2.1:1000":         "192.0.2.1",
		"[2001:db8::1]:1":        "2001:db8::",
		"[2001:db8::ffff:1]:2":   "2001:db8::",
		"[2001:db8:0:ff::1]:3":   "2001:db8::",
		"[2001:db8:0:100::1]:4":  "2001:db8:0:100::",
		"[::ffff:192.0.2.7]:443": "192.0.2.7",
	}
	for remote, want := range tests {
		r := httptest.NewRequest("GET", "/", nil)
		r.RemoteAddr = remote
		r.Header.Set("X-Forwarded-For", "198.51.100.9")
		if got := ClientIP(r); got != want {
			t.Errorf("ClientIP(%s) = %s, want %s", remote, got, want)
		}
	}
}

func TestRateLimited(t *testing.T) {
	for retry, want := range map[time.Duration]string{0: "1", 300 * time.Millisecond: "1", 29500 * time.Millisecond: "30", 90 * time.Second: "90"} {
		rec := httptest.NewRecorder()
		RateLimited(rec, retry)
		if rec.Code != http.StatusTooManyRequests || rec.Header().Get("Retry-After") != want {
			t.Errorf("RateLimited(%v) = %d Retry-After=%q, want %s", retry, rec.Code, rec.Header().Get("Retry-After"), want)
		}
		if decodeEnvelope(t, rec).Code != "rate_limited" {
			t.Errorf("code = %s", rec.Body)
		}
	}
}
