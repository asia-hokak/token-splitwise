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
)

func TestRegistryCancelShares(t *testing.T) {
	var r Registry
	ctxA1, cancelA1 := context.WithCancel(context.Background())
	ctxA2, cancelA2 := context.WithCancel(context.Background())
	ctxB, cancelB := context.WithCancel(context.Background())
	ctxOwn, cancelOwn := context.WithCancel(context.Background())
	defer cancelB()
	defer cancelOwn()
	r.Register("a", cancelA1)
	r.Register("a", cancelA2)
	r.Register("b", cancelB)
	r.Register("", cancelOwn)

	r.CancelShares([]string{"a", "", "missing"})

	if ctxA1.Err() == nil || ctxA2.Err() == nil {
		t.Error("requests on share a were not cancelled")
	}
	if ctxB.Err() != nil || ctxOwn.Err() != nil {
		t.Error("a request outside the stopped shares was cancelled")
	}
	if got := r.shareIDs(); !reflect.DeepEqual(got, []string{"a", "b"}) {
		t.Errorf("shareIDs = %v, want [a b]", got)
	}
}

func TestRegistryUnregister(t *testing.T) {
	var r Registry
	var calls atomic.Int32
	unregister := r.Register("a", func() { calls.Add(1) })
	unregister()
	unregister()
	r.CancelShares([]string{"a"})
	if calls.Load() != 0 {
		t.Errorf("unregistered request cancelled %d times", calls.Load())
	}
	if len(r.byShare) != 0 {
		t.Errorf("registry not empty: %v", r.byShare)
	}
}

func TestRegistryCancelDuringChurn(t *testing.T) {
	var r Registry
	ctx, cancel := context.WithCancel(context.Background())
	defer cancel()
	unregisterLong := r.Register("s0", cancel)

	var wg sync.WaitGroup
	for g := range 16 {
		wg.Go(func() {
			for i := range 300 {
				_, cancel := context.WithCancel(context.Background())
				unregister := r.Register(fmt.Sprintf("s%d", (g+i)%4), cancel)
				_ = r.shareIDs()
				unregister()
				cancel()
			}
		})
	}
	for range 4 {
		wg.Go(func() {
			for range 300 {
				r.CancelShares([]string{"s0", "s1", ""})
			}
		})
	}
	wg.Wait()

	if ctx.Err() == nil {
		t.Fatal("long-lived request on s0 was not cancelled during churn")
	}
	unregisterLong()
	if ids := r.shareIDs(); len(ids) != 0 {
		t.Fatalf("registry not empty after churn: %v", ids)
	}
}

func TestWatchdogCancelsStoppedShares(t *testing.T) {
	var r Registry
	ctxA, cancelA := context.WithCancel(context.Background())
	ctxB, cancelB := context.WithCancel(context.Background())
	ctxOwn, cancelOwn := context.WithCancel(context.Background())
	defer cancelA()
	defer cancelB()
	defer cancelOwn()
	r.Register("a", cancelA)
	r.Register("b", cancelB)
	r.Register("", cancelOwn)

	asked := make(chan []string, 100)
	runCtx, stopRun := context.WithCancel(context.Background())
	done := make(chan struct{})
	go func() {
		defer close(done)
		Watchdog{Registry: &r, Every: 5 * time.Millisecond, Check: func(_ context.Context, ids []string) ([]string, error) {
			select {
			case asked <- ids:
			default:
			}
			return []string{"a"}, nil
		}}.Run(runCtx)
	}()

	select {
	case <-ctxA.Done():
	case <-time.After(2 * time.Second):
		t.Fatal("watchdog did not cancel share a")
	}
	stopRun()
	<-done

	if ctxB.Err() != nil || ctxOwn.Err() != nil {
		t.Error("watchdog cancelled a request it was not told to stop")
	}
	if ids := <-asked; !reflect.DeepEqual(ids, []string{"a", "b"}) {
		t.Errorf("check got %v, want [a b] (own-resource requests are never checked)", ids)
	}
}

func TestWatchdogKeepsGoingAfterCheckError(t *testing.T) {
	var r Registry
	ctxA, cancelA := context.WithCancel(context.Background())
	defer cancelA()
	r.Register("a", cancelA)

	var logs bytes.Buffer
	var calls atomic.Int32
	runCtx, stopRun := context.WithCancel(context.Background())
	done := make(chan struct{})
	go func() {
		defer close(done)
		Watchdog{
			Registry: &r, Every: 5 * time.Millisecond,
			Log: slog.New(slog.NewTextHandler(&logs, nil)),
			Check: func(context.Context, []string) ([]string, error) {
				if calls.Add(1) == 1 {
					return nil, errors.New("database unavailable")
				}
				return []string{"a"}, nil
			},
		}.Run(runCtx)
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
	var r Registry
	_, cancelOwn := context.WithCancel(context.Background())
	defer cancelOwn()
	r.Register("", cancelOwn)

	var calls atomic.Int32
	ctx, cancel := context.WithTimeout(context.Background(), 30*time.Millisecond)
	defer cancel()
	Watchdog{Registry: &r, Every: time.Millisecond, Check: func(context.Context, []string) ([]string, error) {
		calls.Add(1)
		return nil, nil
	}}.Run(ctx)
	if calls.Load() != 0 {
		t.Errorf("check called %d times with only own-resource requests in flight", calls.Load())
	}
}
