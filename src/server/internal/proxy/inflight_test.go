package proxy

import (
	"bytes"
	"context"
	"errors"
	"fmt"
	"log/slog"
	"reflect"
	"sync"
	"sync/atomic"
	"testing"
	"time"

	"github.com/asia-hokak/token-splitwise/server/internal/resource"
)

func TestRegistryCancelShares(t *testing.T) {
	var r registry
	ctxA1, cancelA1 := context.WithCancelCause(context.Background())
	ctxA2, cancelA2 := context.WithCancelCause(context.Background())
	ctxB, cancelB := context.WithCancelCause(context.Background())
	ctxOwn, cancelOwn := context.WithCancelCause(context.Background())
	defer cancelB(nil)
	defer cancelOwn(nil)
	r.register("a", "u", cancelA1)
	r.register("a", "u", cancelA2)
	r.register("b", "u", cancelB)
	r.register("", "u", cancelOwn)

	r.cancelShares(map[string]error{"a": resource.ErrShareExpired, "": resource.ErrShareRevoked, "missing": resource.ErrShareRevoked})

	if context.Cause(ctxA1) != resource.ErrShareExpired || context.Cause(ctxA2) != resource.ErrShareExpired {
		t.Errorf("causes on share a = %v, %v; want ErrShareExpired", context.Cause(ctxA1), context.Cause(ctxA2))
	}
	if ctxB.Err() != nil || ctxOwn.Err() != nil {
		t.Error("a request outside the stopped shares was cancelled")
	}
	if got := r.grants(); !reflect.DeepEqual(got, []resource.Grant{{ShareID: "a", BorrowerID: "u"}, {ShareID: "b", BorrowerID: "u"}}) {
		t.Errorf("grants = %v, want a and b once each", got)
	}
}

func TestRegistryUnregister(t *testing.T) {
	var r registry
	var calls atomic.Int32
	unregister := r.register("a", "u", func(error) { calls.Add(1) })
	unregister()
	unregister()
	r.cancelShares(map[string]error{"a": resource.ErrShareRevoked})
	if calls.Load() != 0 {
		t.Errorf("unregistered request cancelled %d times", calls.Load())
	}
	if len(r.byShare) != 0 {
		t.Errorf("registry not empty: %v", r.byShare)
	}
}

func TestRegistryCancelDuringChurn(t *testing.T) {
	var r registry
	ctx, cancel := context.WithCancelCause(context.Background())
	defer cancel(nil)
	unregisterLong := r.register("s0", "u", cancel)

	var wg sync.WaitGroup
	for g := range 16 {
		wg.Go(func() {
			for i := range 300 {
				_, cancel := context.WithCancelCause(context.Background())
				unregister := r.register(fmt.Sprintf("s%d", (g+i)%4), "u", cancel)
				_ = r.grants()
				unregister()
				cancel(nil)
			}
		})
	}
	for range 4 {
		wg.Go(func() {
			for range 300 {
				r.cancelShares(map[string]error{"s0": resource.ErrShareRevoked, "s1": resource.ErrShareRevoked, "": resource.ErrShareRevoked})
			}
		})
	}
	wg.Wait()

	if ctx.Err() == nil {
		t.Fatal("long-lived request on s0 was not cancelled during churn")
	}
	unregisterLong()
	if grants := r.grants(); len(grants) != 0 {
		t.Fatalf("registry not empty after churn: %v", grants)
	}
}

func TestWatchdogCancelsStoppedSharesAndRevokedGrants(t *testing.T) {
	var r registry
	ctxA1, cancelA1 := context.WithCancelCause(context.Background())
	ctxA2, cancelA2 := context.WithCancelCause(context.Background())
	ctxB, cancelB := context.WithCancelCause(context.Background())
	ctxOwn, cancelOwn := context.WithCancelCause(context.Background())
	defer cancelA1(nil)
	defer cancelA2(nil)
	defer cancelB(nil)
	defer cancelOwn(nil)
	r.register("a", "u1", cancelA1)
	r.register("a", "u2", cancelA2)
	r.register("b", "u1", cancelB)
	r.register("", "u1", cancelOwn)

	asked := make(chan []resource.Grant, 100)
	runCtx, stopRun := context.WithCancel(context.Background())
	done := make(chan struct{})
	go func() {
		defer close(done)
		watchdog{Registry: &r, Every: 5 * time.Millisecond, Check: func(_ context.Context, grants []resource.Grant) (map[string]error, []resource.Grant, error) {
			select {
			case asked <- grants:
			default:
			}
			return map[string]error{"b": resource.ErrLimitExhausted}, []resource.Grant{{ShareID: "a", BorrowerID: "u1"}}, nil
		}}.run(runCtx)
	}()

	for _, ctx := range []context.Context{ctxA1, ctxB} {
		select {
		case <-ctx.Done():
		case <-time.After(2 * time.Second):
			t.Fatal("watchdog did not cancel a stopped request")
		}
	}
	stopRun()
	<-done

	if ctxA2.Err() != nil || ctxOwn.Err() != nil {
		t.Error("watchdog cancelled a request it was not told to stop")
	}
	if !errors.Is(context.Cause(ctxA1), resource.ErrShareRevoked) {
		t.Errorf("revoked grant's cause = %v, want ErrShareRevoked", context.Cause(ctxA1))
	}
	if !errors.Is(context.Cause(ctxB), resource.ErrLimitExhausted) {
		t.Errorf("stopped share's cause = %v, want its reason ErrLimitExhausted", context.Cause(ctxB))
	}
	want := []resource.Grant{{ShareID: "a", BorrowerID: "u1"}, {ShareID: "a", BorrowerID: "u2"}, {ShareID: "b", BorrowerID: "u1"}}
	if grants := <-asked; !reflect.DeepEqual(grants, want) {
		t.Errorf("check got %v, want %v (own-resource requests are never checked)", grants, want)
	}
}

func TestWatchdogKeepsGoingAfterCheckError(t *testing.T) {
	var r registry
	ctxA, cancelA := context.WithCancelCause(context.Background())
	defer cancelA(nil)
	r.register("a", "u", cancelA)

	var logs bytes.Buffer
	var calls atomic.Int32
	runCtx, stopRun := context.WithCancel(context.Background())
	done := make(chan struct{})
	go func() {
		defer close(done)
		watchdog{
			Registry: &r, Every: 5 * time.Millisecond,
			Log: slog.New(slog.NewTextHandler(&logs, nil)),
			Check: func(context.Context, []resource.Grant) (map[string]error, []resource.Grant, error) {
				if calls.Add(1) == 1 {
					return nil, nil, errors.New("database unavailable")
				}
				return map[string]error{"a": resource.ErrShareRevoked}, nil, nil
			},
		}.run(runCtx)
	}()

	select {
	case <-ctxA.Done():
	case <-time.After(2 * time.Second):
		t.Fatal("watchdog stopped after a failed check")
	}
	stopRun()
	<-done
	if !bytes.Contains(logs.Bytes(), []byte("share check failed")) {
		t.Errorf("failed check was not logged: %q", logs.String())
	}
}

func TestWatchdogSkipsCheckWithoutShares(t *testing.T) {
	var r registry
	_, cancelOwn := context.WithCancelCause(context.Background())
	defer cancelOwn(nil)
	r.register("", "u", cancelOwn)

	var calls atomic.Int32
	ctx, cancel := context.WithTimeout(context.Background(), 30*time.Millisecond)
	defer cancel()
	watchdog{Registry: &r, Every: time.Millisecond, Check: func(context.Context, []resource.Grant) (map[string]error, []resource.Grant, error) {
		calls.Add(1)
		return nil, nil, nil
	}}.run(ctx)
	if calls.Load() != 0 {
		t.Errorf("check called %d times with only own-resource requests in flight", calls.Load())
	}
}
