package api

import (
	"math"
	"net"
	"net/http"
	"strconv"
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

const (
	// When full and nothing is idle, new keys are refused rather than growing memory.
	maxLimiterKeys = 100_000
	sweepEvery     = time.Minute
)

type bucket struct {
	tokens float64
	last   time.Time
}

type bucketLimiter struct {
	burst     float64
	window    time.Duration
	now       func() time.Time
	mu        sync.Mutex
	buckets   map[string]*bucket
	lastSweep time.Time
}

func newBucketLimiter(burst float64, window time.Duration, now func() time.Time) *bucketLimiter {
	return &bucketLimiter{burst: burst, window: window, now: now, buckets: map[string]*bucket{}, lastSweep: now()}
}

func (l *bucketLimiter) Allow(key string) (bool, time.Duration) {
	l.mu.Lock()
	defer l.mu.Unlock()

	now := l.now()
	rate := l.burst / l.window.Seconds()
	// At most once a second when full, so a flood cannot make every request walk the map.
	if since := now.Sub(l.lastSweep); since >= sweepEvery || (len(l.buckets) >= maxLimiterKeys && since >= time.Second) {
		l.sweep(now)
	}

	b, found := l.buckets[key]
	if !found {
		if len(l.buckets) >= maxLimiterKeys {
			return false, sweepEvery
		}
		b = &bucket{tokens: l.burst, last: now}
		l.buckets[key] = b
	}
	b.tokens = math.Min(l.burst, b.tokens+now.Sub(b.last).Seconds()*rate)
	b.last = now
	if b.tokens >= 1 {
		b.tokens--
		return true, 0
	}
	return false, time.Duration((1 - b.tokens) / rate * float64(time.Second))
}

// A bucket idle for a whole window is full again, so forgetting it changes nothing.
func (l *bucketLimiter) sweep(now time.Time) {
	for k, b := range l.buckets {
		if now.Sub(b.last) >= l.window {
			delete(l.buckets, k)
		}
	}
	l.lastSweep = now
}

// ClientIP trusts RemoteAddr only: with no reverse proxy, X-Forwarded-For is attacker-set.
// IPv6 is keyed by /56, a common end-site allocation, so rotating through the /64s one
// customer holds does not reset a limit or fill the limiter with fresh keys.
func ClientIP(r *http.Request) string {
	host, _, err := net.SplitHostPort(r.RemoteAddr)
	if err != nil {
		host = r.RemoteAddr
	}
	ip := net.ParseIP(host)
	if ip == nil {
		return host
	}
	if ip4 := ip.To4(); ip4 != nil {
		return ip4.String()
	}
	return ip.Mask(net.CIDRMask(56, 128)).String()
}

// RateLimited writes 429 with Retry-After in whole seconds, at least 1.
func RateLimited(w http.ResponseWriter, retryAfter time.Duration) {
	secs := max(int(math.Ceil(retryAfter.Seconds())), 1)
	w.Header().Set("Retry-After", strconv.Itoa(secs))
	Error(w, http.StatusTooManyRequests, "rate_limited", "too many requests; retry later")
}
