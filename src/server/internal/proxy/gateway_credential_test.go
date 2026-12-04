package proxy

import (
	"context"
	"errors"
	"fmt"
	"net/http"
	"net/http/httptest"
	"sync/atomic"
	"testing"

	"github.com/asia-hokak/token-splitwise/server/internal/resource"
)

func (g *gateway) problems() []credentialProblem {
	g.mu.Lock()
	defer g.mu.Unlock()
	return append([]credentialProblem(nil), g.h.d.Resources.(*fakeResources).problems...)
}

func (g *gateway) countedUpstream() *atomic.Int32 {
	var hits atomic.Int32
	upstream := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, _ *http.Request) {
		hits.Add(1)
		w.WriteHeader(http.StatusUnauthorized)
	}))
	g.t.Cleanup(upstream.Close)
	g.h.d.Resources.(*fakeResources).baseURL = upstream.URL
	return &hits
}

func TestGatewayExpiredCredentialSendsNothingAndNotifies(t *testing.T) {
	for _, stream := range []bool{false, true} {
		t.Run(fmt.Sprintf("stream=%v", stream), func(t *testing.T) {
			g := newGateway(t)
			hits := g.countedUpstream()
			ctx, cancel := context.WithCancel(g.ctx)
			defer cancel()
			g.mu.Lock()
			g.admitErr = resource.ErrCredentialExpired
			g.h.d.Resources.(*fakeResources).onAdmit = cancel // the client leaves before the answer
			g.mu.Unlock()

			rec := g.chatAs(ctx, g.borrower, fmt.Sprintf(`{"model":%q,"stream":%v,"messages":[{"role":"user","content":"hi"}]}`,
				g.shareID+"/"+modelPriced, stream))

			if rec.Code != http.StatusBadGateway || decodeErrorCode(t, rec) != "credential_expired" || rec.Header().Get("x-should-retry") != "false" {
				t.Fatalf("%d %s x-should-retry %q; want 502 credential_expired with false", rec.Code, rec.Body.String(), rec.Header().Get("x-should-retry"))
			}
			if hits.Load() != 0 || len(g.events()) != 0 || len(g.settles) != 0 {
				t.Fatalf("upstream hits %d events %d settles %d; want none", hits.Load(), len(g.events()), len(g.settles))
			}
			if spent, reserved := g.spentReserved(); spent != 0 || reserved != 0 {
				t.Fatalf("spent %d reserved %d; want 0 and 0", spent, reserved)
			}
			if got := g.problems(); len(got) != 1 || got[0] != (credentialProblem{g.provider, fakeNonce, true, nil}) {
				t.Fatalf("credential problems = %+v, want one expiry of %s with a live context", got, g.provider)
			}
		})
	}
}

func TestGatewayRejectedCredentialNotifiesEachTime(t *testing.T) {
	g := newGateway(t)
	g.countedUpstream()
	for range 2 {
		if rec := g.chat(g.shareID, modelPriced, false); decodeErrorCode(t, rec) != "credential_rejected" {
			t.Fatalf("%d %s", rec.Code, rec.Body.String())
		}
	}
	want := credentialProblem{g.provider, fakeNonce, false, nil}
	if got := g.problems(); len(got) != 2 || got[0] != want || got[1] != want {
		t.Fatalf("credential problems = %+v, want two refusals of %s", got, g.provider)
	}
}

func TestGatewayNotifyFailureKeepsTheAnswer(t *testing.T) {
	g := newGateway(t)
	g.countedUpstream()
	g.h.d.Resources.(*fakeResources).problemErr = errors.New("database down")

	rec := g.chat(g.shareID, modelPriced, false)
	if rec.Code != http.StatusBadGateway || decodeErrorCode(t, rec) != "credential_rejected" {
		t.Fatalf("%d %s", rec.Code, rec.Body.String())
	}
	if len(g.problems()) != 1 {
		t.Fatal("hook not called")
	}
}

func TestGatewayOtherFailuresDoNotNotify(t *testing.T) {
	for _, tc := range []struct {
		name     string
		admitErr error
		model    string
		code     string
	}{
		{"success", nil, modelPriced, ""},
		{"upstream 500", nil, modelFail, "upstream_error"},
		{"upstream 429", nil, modelLimited, "upstream_rate_limited"},
		{"unreadable credential", resource.ErrCredentialUnavailable, modelPriced, "credential_unavailable"},
		{"exhausted share", resource.ErrLimitExhausted, modelPriced, "limit_exhausted"},
	} {
		t.Run(tc.name, func(t *testing.T) {
			g := newGateway(t)
			g.mu.Lock()
			g.admitErr = tc.admitErr
			g.mu.Unlock()
			rec := g.chat(g.shareID, tc.model, false)
			if tc.code == "" && rec.Code != http.StatusOK || tc.code != "" && decodeErrorCode(t, rec) != tc.code {
				t.Fatalf("%d %s, want %q", rec.Code, rec.Body.String(), tc.code)
			}
			if got := g.problems(); len(got) != 0 {
				t.Fatalf("credential problems = %+v, want none", got)
			}
		})
	}
}
