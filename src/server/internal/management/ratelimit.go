package management

import (
	"math"
	"net"
	"net/http"
	"strconv"
	"sync"
	"time"

	"github.com/asia-hokak/token-splitwise/server/internal/management/api"
)

type limiterPolicy struct {
	Burst  float64
	Window time.Duration
}

// Token buckets: Burst at once, refilled at Burst per Window.
var defaultLimits = map[api.RateLimit]limiterPolicy{
	api.AuthLimit:          {Burst: 10, Window: time.Minute},
	api.FriendRequestLimit: {Burst: 20, Window: time.Hour},
	api.ShareRequestLimit:  {Burst: 30, Window: time.Hour},
	api.ProxyLimit:         {Burst: 120, Window: time.Minute},
}

const (
	// When full and nothing is idle, new keys are refused rather than growing memory.
	maxLimiterKeys = 100_000
	sweepEvery     = time.Minute
)

type bucket struct {
	tokens float64
	last   time.Time
}

type limiter struct {
	policy    limiterPolicy
	now       func() time.Time
	mu        sync.Mutex
	buckets   map[string]*bucket
	lastSweep time.Time
}

func newLimiter(p limiterPolicy, now func() time.Time) *limiter {
	return &limiter{policy: p, now: now, buckets: map[string]*bucket{}, lastSweep: now()}
}

func (l *limiter) allow(key string) (ok bool, retryAfter time.Duration) {
	l.mu.Lock()
	defer l.mu.Unlock()

	now := l.now()
	rate := l.policy.Burst / l.policy.Window.Seconds()
	// At most once a second when full, so a flood cannot make every request walk the map.
	if since := now.Sub(l.lastSweep); since >= sweepEvery || (len(l.buckets) >= maxLimiterKeys && since >= time.Second) {
		l.sweep(now)
	}

	b, found := l.buckets[key]
	if !found {
		if len(l.buckets) >= maxLimiterKeys {
			return false, sweepEvery
		}
		b = &bucket{tokens: l.policy.Burst, last: now}
		l.buckets[key] = b
	}
	b.tokens = math.Min(l.policy.Burst, b.tokens+now.Sub(b.last).Seconds()*rate)
	b.last = now
	if b.tokens >= 1 {
		b.tokens--
		return true, 0
	}
	return false, time.Duration((1 - b.tokens) / rate * float64(time.Second))
}

// A bucket idle for a whole Window is full again, so forgetting it changes nothing.
func (l *limiter) sweep(now time.Time) {
	for k, b := range l.buckets {
		if now.Sub(b.last) >= l.policy.Window {
			delete(l.buckets, k)
		}
	}
	l.lastSweep = now
}

// clientIP trusts RemoteAddr only: with no reverse proxy, X-Forwarded-For is attacker-set.
// IPv6 is keyed by /64 so rotating addresses within one allocation does not reset it.
func clientIP(r *http.Request) string {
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
	return ip.Mask(net.CIDRMask(64, 128)).String()
}

func writeRateLimited(w http.ResponseWriter, retryAfter time.Duration) {
	secs := int(math.Ceil(retryAfter.Seconds()))
	if secs < 1 {
		secs = 1
	}
	w.Header().Set("Retry-After", strconv.Itoa(secs))
	api.Error(w, http.StatusTooManyRequests, "rate_limited", "too many requests; retry later")
}
