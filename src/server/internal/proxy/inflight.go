package proxy

import (
	"cmp"
	"context"
	"log/slog"
	"slices"
	"sync"
	"time"

	"github.com/asia-hokak/token-splitwise/server/internal/resource"
)

// registry tracks in-flight requests by share id ("" for own-resource use) and borrower.
// The zero value is ready to use and safe for concurrent use.
type registry struct {
	mu      sync.Mutex
	next    uint64
	byShare map[string]map[uint64]inflight
}

type inflight struct {
	borrowerID string
	cancel     context.CancelCauseFunc
}

// register tracks a request until the returned func is called; calling it again is a no-op.
func (r *registry) register(shareID, borrowerID string, cancel context.CancelCauseFunc) (unregister func()) {
	r.mu.Lock()
	defer r.mu.Unlock()
	if r.byShare == nil {
		r.byShare = map[string]map[uint64]inflight{}
	}
	if r.byShare[shareID] == nil {
		r.byShare[shareID] = map[uint64]inflight{}
	}
	r.next++
	id := r.next
	r.byShare[shareID][id] = inflight{borrowerID, cancel}
	return sync.OnceFunc(func() {
		r.mu.Lock()
		defer r.mu.Unlock()
		delete(r.byShare[shareID], id)
		if len(r.byShare[shareID]) == 0 {
			delete(r.byShare, shareID)
		}
	})
}

// cancelShares cancels every request on each share with that share's reason as the cause.
// It never cancels own-resource requests, even when given "".
func (r *registry) cancelShares(stopped map[string]error) {
	type stop struct {
		cancel context.CancelCauseFunc
		reason error
	}
	var stops []stop
	r.mu.Lock()
	for id, reason := range stopped {
		if id == "" {
			continue
		}
		for _, f := range r.byShare[id] {
			stops = append(stops, stop{f.cancel, reason})
		}
	}
	r.mu.Unlock()
	for _, s := range stops {
		s.cancel(s.reason)
	}
}

// cancelGrants cancels each borrower's requests on that share with resource.ErrShareRevoked
// as the cause; other borrowers of the share keep theirs.
func (r *registry) cancelGrants(grants []resource.Grant) {
	var cancels []context.CancelCauseFunc
	r.mu.Lock()
	for _, g := range grants {
		if g.ShareID == "" {
			continue
		}
		for _, f := range r.byShare[g.ShareID] {
			if f.borrowerID == g.BorrowerID {
				cancels = append(cancels, f.cancel)
			}
		}
	}
	r.mu.Unlock()
	for _, cancel := range cancels {
		cancel(resource.ErrShareRevoked)
	}
}

func (r *registry) grants() []resource.Grant {
	r.mu.Lock()
	defer r.mu.Unlock()
	var out []resource.Grant
	for shareID, reqs := range r.byShare {
		if shareID == "" {
			continue
		}
		for _, f := range reqs {
			out = append(out, resource.Grant{ShareID: shareID, BorrowerID: f.borrowerID})
		}
	}
	slices.SortFunc(out, func(a, b resource.Grant) int {
		return cmp.Or(cmp.Compare(a.ShareID, b.ShareID), cmp.Compare(a.BorrowerID, b.BorrowerID))
	})
	return slices.Compact(out)
}

// watchdog cancels in-flight requests whose share must stop, or whose borrower may no
// longer use the share. Check maps each of the grants' shares that must stop to its
// admission error, and returns the grants whose borrower has lost access.
type watchdog struct {
	Registry *registry
	Every    time.Duration
	Check    func(ctx context.Context, grants []resource.Grant) (stopped map[string]error, revoked []resource.Grant, err error)
	Log      *slog.Logger // test seam; nil means slog.Default()
}

// run blocks until ctx is done. A failed check is logged and retried on the next tick.
func (w watchdog) run(ctx context.Context) {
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
		grants := w.Registry.grants()
		if len(grants) == 0 {
			continue
		}
		// A hung check must not stall cancellation past the next tick.
		checkCtx, cancel := context.WithTimeout(ctx, w.Every)
		stopped, revoked, err := w.Check(checkCtx, grants)
		cancel()
		if err != nil {
			if ctx.Err() != nil {
				return
			}
			log.Error("proxy watchdog: share check failed", "grants", len(grants), "error", err)
			continue
		}
		w.Registry.cancelShares(stopped)
		w.Registry.cancelGrants(revoked)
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
