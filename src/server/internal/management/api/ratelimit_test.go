package api

import (
	"fmt"
	"net/http"
	"net/http/httptest"
	"net/netip"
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

func TestClientAddrHopSelection(t *testing.T) {
	trusted := []netip.Prefix{
		netip.MustParsePrefix("10.0.0.0/8"),
		netip.MustParsePrefix("192.0.2.10/32"),
		netip.MustParsePrefix("2001:db8:ffff::/48"),
	}
	tests := []struct {
		name, remote string
		xff          []string
		want         string
	}{
		{"untrusted remote ignores spoofed XFF", "198.51.100.1:1", []string{"203.0.113.5"}, "198.51.100.1"},
		{"trusted remote, single hop", "10.0.0.1:1", []string{"203.0.113.5"}, "203.0.113.5"},
		{"several trusted hops", "10.0.0.1:1", []string{"1.2.3.4, 203.0.113.5, 10.0.0.3,192.0.2.10"}, "203.0.113.5"},
		{"all hops trusted takes leftmost", "10.0.0.1:1", []string{"10.0.0.5, 192.0.2.10, 10.0.0.4"}, "10.0.0.5"},
		{"missing header", "10.0.0.1:1", nil, "10.0.0.1"},
		{"empty header", "10.0.0.1:1", []string{""}, "10.0.0.1"},
		{"garbage hop on the walk", "10.0.0.1:1", []string{"203.0.113.5, not-an-ip"}, "10.0.0.1"},
		{"garbage between trusted hops", "10.0.0.1:1", []string{"203.0.113.5, garbage, 10.0.0.3"}, "10.0.0.1"},
		{"empty hop on the walk", "10.0.0.1:1", []string{"203.0.113.5, , 10.0.0.3"}, "10.0.0.1"},
		{"hop with a port", "10.0.0.1:1", []string{"203.0.113.5:4711"}, "10.0.0.1"},
		{"garbage left of the client is never read", "10.0.0.1:1", []string{"garbage, 203.0.113.5"}, "203.0.113.5"},
		{"multiple header lines", "10.0.0.1:1", []string{"1.2.3.4, 203.0.113.5", "10.0.0.2"}, "203.0.113.5"},
		{"multiple header lines, client on the last", "10.0.0.1:1", []string{"203.0.113.9", "203.0.113.5, 10.0.0.2"}, "203.0.113.5"},
		{"IPv6 proxy and client", "[2001:db8:ffff::1]:443", []string{"2001:db8:1::7, 2001:db8:ffff::2"}, "2001:db8:1::7"},
		{"IPv4-mapped remote and hop", "[::ffff:10.0.0.1]:1", []string{"::ffff:203.0.113.5, ::ffff:10.0.0.9"}, "203.0.113.5"},
		{"zone stripped", "10.0.0.1:1", []string{"fe80::1%eth0"}, "fe80::1"},
		{"untrusted mapped remote", "[::ffff:198.51.100.1]:1", []string{"203.0.113.5"}, "198.51.100.1"},
	}
	for _, tt := range tests {
		t.Run(tt.name, func(t *testing.T) {
			r := httptest.NewRequest("GET", "/", nil)
			r.RemoteAddr = tt.remote
			for _, v := range tt.xff {
				r.Header.Add("X-Forwarded-For", v)
			}
			if got := clientAddr(r, trusted); got.String() != tt.want {
				t.Errorf("clientAddr = %s, want %s", got, tt.want)
			}
		})
	}
	r := httptest.NewRequest("GET", "/", nil)
	r.RemoteAddr = "10.0.0.1:1"
	r.Header.Set("X-Forwarded-For", "203.0.113.5")
	if got := clientAddr(r, nil); got.String() != "10.0.0.1" {
		t.Errorf("no trusted proxies: clientAddr = %s, want RemoteAddr", got)
	}
}

func TestClientIPBehindTrustedProxy(t *testing.T) {
	trusted := []netip.Prefix{netip.MustParsePrefix("10.0.0.0/8")}
	for xff, want := range map[string]string{
		"203.0.113.5":            "203.0.113.5",
		"2001:db8:0:ff::1":       "2001:db8::",
		"::ffff:203.0.113.5":     "203.0.113.5",
		"not-an-ip":              "10.0.0.1",
		"203.0.113.5, 10.0.0.77": "203.0.113.5",
	} {
		r := httptest.NewRequest("GET", "/", nil)
		r.RemoteAddr = "10.0.0.1:1"
		r.Header.Set("X-Forwarded-For", xff)
		if got := ClientIP(WithClientIP(r, trusted)); got != want {
			t.Errorf("ClientIP with XFF %q = %s, want %s", xff, got, want)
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
