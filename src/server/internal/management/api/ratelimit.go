package api

import (
	"container/list"
	"context"
	"math"
	"net"
	"net/http"
	"net/netip"
	"strconv"
	"strings"
	"sync"
	"time"
)

type Limiter interface {
	Allow(key string) (ok bool, retryAfter time.Duration)
}

// NewLimiter is a per-key token bucket: burst requests at once, refilled at burst per window.
func NewLimiter(burst int, window time.Duration) Limiter {
	return newBucketLimiter(float64(burst), window, time.Now)
}

// NewLoginLimiter is the per-account brute-force limit; key it handle+"|"+ClientIP(r).
func NewLoginLimiter() Limiter { return NewLimiter(10, 15*time.Minute) }

// When full, the least recently used key is forgotten, so a flood of new keys can never
// lock a fresh one out. That key's bucket has refilled the longest, so forgetting it loses
// the least; refusing new keys instead would let a spray of junk handles deny every login.
const maxLimiterKeys = 100_000

type bucket struct {
	key    string
	tokens float64
	last   time.Time
}

type bucketLimiter struct {
	burst   float64
	window  time.Duration
	now     func() time.Time
	mu      sync.Mutex
	buckets map[string]*list.Element // of *bucket, in lru
	lru     list.List                // most recently used first
}

func newBucketLimiter(burst float64, window time.Duration, now func() time.Time) *bucketLimiter {
	return &bucketLimiter{burst: burst, window: window, now: now, buckets: map[string]*list.Element{}}
}

func (l *bucketLimiter) Allow(key string) (bool, time.Duration) {
	l.mu.Lock()
	defer l.mu.Unlock()

	now := l.now()
	// A bucket idle for a whole window is full again, so forgetting it changes nothing.
	for e := l.lru.Back(); e != nil && now.Sub(e.Value.(*bucket).last) >= l.window; e = l.lru.Back() {
		l.forget(e)
	}

	e, found := l.buckets[key]
	if !found {
		if len(l.buckets) >= maxLimiterKeys {
			l.forget(l.lru.Back())
		}
		e = l.lru.PushFront(&bucket{key: key, tokens: l.burst, last: now})
		l.buckets[key] = e
	}
	l.lru.MoveToFront(e)
	b := e.Value.(*bucket)
	rate := l.burst / l.window.Seconds()
	b.tokens = math.Min(l.burst, b.tokens+now.Sub(b.last).Seconds()*rate)
	b.last = now
	if b.tokens >= 1 {
		b.tokens--
		return true, 0
	}
	return false, time.Duration((1 - b.tokens) / rate * float64(time.Second))
}

func (l *bucketLimiter) forget(e *list.Element) {
	delete(l.buckets, l.lru.Remove(e).(*bucket).key)
}

type clientIPKey struct{}

// ClientIP is the address WithClientIP resolved, else RemoteAddr's.
// IPv6 is keyed by /56, a common end-site allocation, so rotating through the /64s one
// customer holds does not reset a limit or fill the limiter with fresh keys.
func ClientIP(r *http.Request) string {
	ip, _ := r.Context().Value(clientIPKey{}).(netip.Addr)
	host := r.RemoteAddr
	if !ip.IsValid() {
		ip, host = remoteAddr(r)
	}
	switch {
	case !ip.IsValid():
		return host
	case ip.Is4():
		return ip.String()
	}
	p, _ := ip.Prefix(56)
	return p.Addr().String()
}

// WithClientIP resolves the client address once per request, for ClientIP to read.
func WithClientIP(r *http.Request, trusted []netip.Prefix) *http.Request {
	return r.WithContext(context.WithValue(r.Context(), clientIPKey{}, clientAddr(r, trusted)))
}

// clientAddr reads X-Forwarded-For only from a trusted proxy, and only as far as the first
// untrusted hop: every hop left of it is whatever the client chose to send. An unparseable
// hop on that walk means a proxy did not append the address it saw, so RemoteAddr is used.
func clientAddr(r *http.Request, trusted []netip.Prefix) netip.Addr {
	remote, _ := remoteAddr(r)
	if !isTrusted(remote, trusted) {
		return remote
	}
	var hops []string
	for _, v := range r.Header.Values("X-Forwarded-For") {
		hops = append(hops, strings.Split(v, ",")...)
	}
	ip := remote
	for i := len(hops) - 1; i >= 0; i-- {
		hop, err := netip.ParseAddr(strings.TrimSpace(hops[i]))
		if err != nil {
			return remote
		}
		ip = normalize(hop)
		if !isTrusted(ip, trusted) {
			break
		}
	}
	return ip
}

func remoteAddr(r *http.Request) (netip.Addr, string) {
	host, _, err := net.SplitHostPort(r.RemoteAddr)
	if err != nil {
		host = r.RemoteAddr
	}
	ip, err := netip.ParseAddr(host)
	if err != nil {
		return netip.Addr{}, host
	}
	return normalize(ip), host
}

func normalize(ip netip.Addr) netip.Addr { return ip.Unmap().WithZone("") }

func isTrusted(ip netip.Addr, trusted []netip.Prefix) bool {
	for _, p := range trusted {
		if p.Contains(ip) {
			return true
		}
	}
	return false
}

// RateLimited writes 429 with Retry-After in whole seconds, at least 1.
func RateLimited(w http.ResponseWriter, retryAfter time.Duration) {
	rateLimited(w, retryAfter, "too many requests; retry later")
}

// ProxyRateLimited is RateLimited for the per-user limit on /v1 routes, shared by all of a user's keys.
func ProxyRateLimited(w http.ResponseWriter, retryAfter time.Duration) {
	rateLimited(w, retryAfter, "Too many requests from your account; wait a moment and try again.")
}

func rateLimited(w http.ResponseWriter, retryAfter time.Duration, message string) {
	secs := max(int(math.Ceil(retryAfter.Seconds())), 1)
	w.Header().Set("Retry-After", strconv.Itoa(secs))
	Error(w, http.StatusTooManyRequests, "rate_limited", message)
}
