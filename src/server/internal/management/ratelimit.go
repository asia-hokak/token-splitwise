package management

import (
	"time"

	"github.com/asia-hokak/token-splitwise/server/internal/management/api"
)

// Per-IP limits stay generous: many people can share one NAT address. Brute force against
// one account is stopped by api.NewLoginLimiter, keyed by handle and IP.
func defaultLimiters() map[api.RateLimit]api.Limiter {
	return map[api.RateLimit]api.Limiter{
		api.RegisterLimit:      api.NewLimiter(100, time.Hour),
		api.LoginIPLimit:       api.NewLimiter(300, 10*time.Minute),
		api.FriendRequestLimit: api.NewLimiter(20, time.Hour),
		api.ShareRequestLimit:  api.NewLimiter(30, time.Hour),
		api.ProxyLimit:         api.NewLimiter(120, time.Minute),
	}
}

func perIP(l api.RateLimit) bool { return l == api.RegisterLimit || l == api.LoginIPLimit }
