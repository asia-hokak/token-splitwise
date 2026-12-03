package proxy

import (
	"context"
	"log/slog"
	"slices"
	"sync"
	"time"
)

// Registry tracks in-flight requests by share id ("" for own-resource use). The zero
// value is ready to use and safe for concurrent use.
type Registry struct {
	mu      sync.Mutex
	next    uint64
	byShare map[string]map[uint64]context.CancelFunc
}

// Register tracks a request until the returned func is called; calling it again is a no-op.
func (r *Registry) Register(shareID string, cancel context.CancelFunc) (unregister func()) {
	r.mu.Lock()
	defer r.mu.Unlock()
	if r.byShare == nil {
		r.byShare = map[string]map[uint64]context.CancelFunc{}
	}
	if r.byShare[shareID] == nil {
		r.byShare[shareID] = map[uint64]context.CancelFunc{}
	}
	r.next++
	id := r.next
	r.byShare[shareID][id] = cancel
	return sync.OnceFunc(func() {
		r.mu.Lock()
		defer r.mu.Unlock()
		delete(r.byShare[shareID], id)
		if len(r.byShare[shareID]) == 0 {
			delete(r.byShare, shareID)
		}
	})
}

// CancelShares never cancels own-resource requests, even when given "".
func (r *Registry) CancelShares(shareIDs []string) {
	var cancels []context.CancelFunc
	r.mu.Lock()
	for _, id := range shareIDs {
		if id == "" {
			continue
		}
		for _, cancel := range r.byShare[id] {
			cancels = append(cancels, cancel)
		}
	}
	r.mu.Unlock()
	for _, cancel := range cancels {
		cancel()
	}
}

func (r *Registry) shareIDs() []string {
	r.mu.Lock()
	defer r.mu.Unlock()
	ids := make([]string, 0, len(r.byShare))
	for id := range r.byShare {
		if id != "" {
			ids = append(ids, id)
		}
	}
	slices.Sort(ids)
	return ids
}

// Watchdog cancels in-flight requests whose share must stop. Check returns the subset
// of shareIDs that is revoked, expired, past ends_at or USD-exhausted.
type Watchdog struct {
	Registry *Registry
	Every    time.Duration
	Check    func(ctx context.Context, shareIDs []string) (stop []string, err error)
	Log      *slog.Logger // nil means slog.Default()
}

// Run blocks until ctx is done. A failed check is logged and retried on the next tick.
func (w Watchdog) Run(ctx context.Context) {
	log := w.Log
	if log == nil {
		log = slog.Default()
	}
	ticker := time.NewTicker(w.Every)
	defer ticker.Stop()
	for {
		select {
		case <-ctx.Done():
			return
		case <-ticker.C:
		}
		ids := w.Registry.shareIDs()
		if len(ids) == 0 {
			continue
		}
		// A hung check must not stall cancellation past the next tick.
		checkCtx, cancel := context.WithTimeout(ctx, w.Every)
		stop, err := w.Check(checkCtx, ids)
		cancel()
		if err != nil {
			if ctx.Err() != nil {
				return
			}
			log.Error("proxy watchdog: share check failed", "shares", len(ids), "error", err)
			continue
		}
		w.Registry.CancelShares(stop)
	}
}

// slots caps concurrent requests per user and in total. Safe for concurrent use.
type slots struct {
	perUser, total int

	mu     sync.Mutex
	inUse  int
	byUser map[string]int
}

func (s *slots) acquire(userID string) bool {
	s.mu.Lock()
	defer s.mu.Unlock()
	if s.inUse >= s.total || s.byUser[userID] >= s.perUser {
		return false
	}
	if s.byUser == nil {
		s.byUser = map[string]int{}
	}
	s.inUse++
	s.byUser[userID]++
	return true
}

func (s *slots) release(userID string) {
	s.mu.Lock()
	defer s.mu.Unlock()
	s.inUse--
	if s.byUser[userID]--; s.byUser[userID] <= 0 {
		delete(s.byUser, userID)
	}
}
