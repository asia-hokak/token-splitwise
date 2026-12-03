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
		// Each share or settlement notifies people (a group share, every member). Creating one
		// is a deliberate act, so these stop a flood while staying far above real use.
		api.ShareLimit:      api.NewLimiter(60, time.Hour),
		api.SettlementLimit: api.NewLimiter(60, time.Hour),
		// Every create resolves a caller-chosen base_url host.
		api.ProviderLimit: api.NewLimiter(60, time.Hour),
		// A coding agent fires bursts of parallel requests; this only stops runaway loops.
		api.ProxyLimit: api.NewLimiter(600, time.Minute),
	}
}

func perIP(l api.RateLimit) bool { return l == api.RegisterLimit || l == api.LoginIPLimit }
