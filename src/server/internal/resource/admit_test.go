package resource

import (
	"context"
	"errors"
	"fmt"
	"maps"
	"slices"
	"strings"
	"sync"
	"testing"
	"time"

	"github.com/jackc/pgx/v5"

	"github.com/asia-hokak/token-splitwise/server/internal/accounting"
	"github.com/asia-hokak/token-splitwise/server/internal/storage"
)

func priced(nanos int64) AdmitRequest {
	return AdmitRequest{Estimate: func(context.Context, storage.Querier, string, int) (accounting.Money, bool) {
		return accounting.FromNanos(nanos), true
	}}
}

func (f *fixture) reservation(id string) (reserved, spent int64, used int) {
	f.t.Helper()
	if err := f.pool.QueryRow(f.ctx, `SELECT reserved_nano, spent_nano, requests_used FROM shares WHERE id = $1`, id).
		Scan(&reserved, &spent, &used); err != nil {
		f.t.Fatal(err)
	}
	return reserved, spent, used
}

func (f *fixture) settle(shareID string, reserved int64, cost *accounting.Money) bool {
	f.t.Helper()
	var exhausted bool
	err := storage.WithTx(f.ctx, f.pool, func(tx pgx.Tx) error {
		var err error
		exhausted, err = Settle(f.ctx, tx, shareID, reserved, cost)
		return err
	})
	if err != nil {
		f.t.Fatalf("Settle: %v", err)
	}
	return exhausted
}

func TestAdmitRejections(t *testing.T) {
	f := newFixture(t)
	alice, bob, carol, eve := f.user("alice"), f.user("bob"), f.user("carol"), f.user("eve")
	f.befriend(alice, bob)
	g := f.group("g", alice, carol)
	p := f.provider(alice, visibilityFriends)

	newShare := func(mutate func(*shareTerms)) share {
		terms := f.terms()
		if mutate != nil {
			mutate(&terms)
		}
		return f.share(alice, p.ID, toUser(bob), approvalAuto, terms)
	}
	setStatus := func(status string) string {
		sh := newShare(nil)
		f.exec(`UPDATE shares SET status = $2 WHERE id = $1`, sh.ID, status)
		return sh.ID
	}
	ask := f.share(alice, p.ID, toUser(bob), approvalAsk, f.terms())
	future := newShare(func(t *shareTerms) { start := f.now.Add(time.Hour); t.StartsAt = &start })
	pastEnd := newShare(nil)
	f.exec(`UPDATE shares SET ends_at = $2, starts_at = $3 WHERE id = $1`, pastEnd.ID, f.now, f.now.Add(-time.Hour))
	usdCapped := newShare(func(t *shareTerms) { t.USDLimit = usd("1") })
	requestCapped := newShare(func(t *shareTerms) { t.RequestLimit = intp(1) })
	f.exec(`UPDATE shares SET requests_used = 1 WHERE id = $1`, requestCapped.ID)
	unfriended := f.share(alice, p.ID, toUser(bob), approvalAuto, f.terms())
	groupShare := f.share(alice, p.ID, toGroup(g), approvalAuto, f.terms())

	tests := []struct {
		name, user, id, model string
		req                   AdmitRequest
		want                  error
	}{
		{"malformed id", bob, "nope", "model-a", priced(1), ErrNotFound},
		{"unknown id", bob, "0190f1c2-0000-7000-8000-000000000009", "model-a", priced(1), ErrNotFound},
		{"someone else's share", eve, ask.ID, "model-a", priced(1), ErrNotFound},
		{"someone else's provider", bob, p.ID, "model-a", priced(1), ErrNotFound},
		{"lender through own group share", alice, groupShare.ID, "model-a", priced(1), ErrNotFound},
		{"non-member on group share", bob, groupShare.ID, "model-a", priced(1), ErrNotFound},
		{"paused", bob, setStatus(statusPaused), "model-a", priced(1), ErrSharePaused},
		{"revoked", bob, setStatus(statusRevoked), "model-a", priced(1), ErrShareRevoked},
		{"expired", bob, setStatus(statusExpired), "model-a", priced(1), ErrShareExpired},
		{"exhausted", bob, setStatus(statusExhausted), "model-a", priced(1), ErrLimitExhausted},
		{"active past ends_at", bob, pastEnd.ID, "model-a", priced(1), ErrShareExpired},
		{"not started", bob, future.ID, "model-a", priced(1), ErrShareScheduled},
		{"ask mode", bob, ask.ID, "model-a", priced(1), ErrShareRequiresApproval},
		{"model not in share", bob, newShare(nil).ID, "model-b", priced(1), ErrModelNotAllowed},
		{"no rate card on a USD cap", bob, usdCapped.ID, "model-a", AdmitRequest{}, ErrPricingUnavailable},
		{"reservation over the USD cap", bob, usdCapped.ID, "model-a", priced(1_000_000_001), ErrLimitCannotCover},
		{"request limit used", bob, requestCapped.ID, "model-a", priced(1), ErrLimitExhausted},
		{"own provider, unknown model", alice, p.ID, "model-z", AdmitRequest{}, ErrModelNotAllowed},
	}
	for _, tt := range tests {
		t.Run(tt.name, func(t *testing.T) {
			a, err := f.s.Admit(f.ctx, tt.user, tt.id, tt.model, tt.req)
			wantErr(t, err, tt.want)
			if tt.want == ErrLimitExhausted && errors.Is(err, ErrLimitCannotCover) {
				t.Fatalf("err = %v, want plain %v", err, ErrLimitExhausted)
			}
			if a.Credential != nil {
				t.Fatal("credential returned with a rejection")
			}
		})
	}
	_, err := f.s.Admit(f.ctx, bob, future.ID, "model-a", priced(1))
	if se := (*ShareScheduledError)(nil); !errors.As(err, &se) || !se.StartsAt.Equal(*future.Terms.StartsAt) {
		t.Fatalf("not started: err = %v, want a ShareScheduledError at %v", err, future.Terms.StartsAt)
	}
	f.unfriend(alice, bob)
	_, err = f.s.Admit(f.ctx, bob, unfriended.ID, "model-a", priced(1))
	wantErr(t, err, ErrShareRevoked)

	if f.shareStatus(pastEnd.ID) != statusExpired {
		t.Fatal("admitting past ends_at did not expire the share")
	}
	if _, _, used := f.reservation(usdCapped.ID); used != 0 {
		t.Fatalf("rejected admissions counted %d requests", used)
	}
}

func TestAdmitReservesAndSettles(t *testing.T) {
	f := newFixture(t)
	alice, bob := f.user("alice"), f.user("bob")
	f.befriend(alice, bob)
	p := f.provider(alice, visibilityFriends)
	terms := f.terms("model-a", "model-b")
	terms.USDLimit = usd("1")
	terms.MaxOutputTokens = intp(1000)
	sh := f.share(alice, p.ID, toUser(bob), approvalAuto, terms)

	var asked int
	var askedKind string
	req := AdmitRequest{MaxOutputTokens: 5000, Estimate: func(_ context.Context, _ storage.Querier, kind string, max int) (accounting.Money, bool) {
		askedKind, asked = kind, max
		return accounting.FromNanos(300_000_000), true
	}}
	a, err := f.s.Admit(f.ctx, bob, sh.ID, "model-b", req)
	if err != nil {
		t.Fatal(err)
	}
	if a.ShareID != sh.ID || a.ProviderID != p.ID || a.LenderID != alice || a.ProviderKind != kindAnthropic ||
		a.MaxOutputTokens != 1000 || asked != 1000 || askedKind != kindAnthropic || a.ReservedNano != 300_000_000 ||
		string(a.Credential) != "synthetic-credential" {
		t.Fatalf("admission = %+v (estimate asked for %d)", a, asked)
	}
	_, err = f.s.Admit(f.ctx, bob, sh.ID, "model-c", priced(1))
	wantErr(t, err, ErrModelNotAllowed)
	if reserved, _, used := f.reservation(sh.ID); reserved != 300_000_000 || used != 1 {
		t.Fatalf("after admit reserved=%d used=%d", reserved, used)
	}

	second, err := f.s.Admit(f.ctx, bob, sh.ID, "model-a", priced(600_000_000))
	if err != nil {
		t.Fatal(err)
	}
	_, err = f.s.Admit(f.ctx, bob, sh.ID, "model-a", priced(200_000_000))
	wantErr(t, err, ErrLimitExhausted)

	if err := f.s.Release(f.ctx, sh.ID, second.ReservedNano); err != nil {
		t.Fatal(err)
	}
	if exhausted := f.settle(sh.ID, a.ReservedNano, usd("0.25")); exhausted {
		t.Fatal("exhausted at 25%")
	}
	if reserved, spent, used := f.reservation(sh.ID); reserved != 0 || spent != 250_000_000 || used != 2 {
		t.Fatalf("after settle reserved=%d spent=%d used=%d", reserved, spent, used)
	}
	if f.settle(sh.ID, 0, nil) {
		t.Fatal("unresolved cost exhausted the share")
	}
	for user := range map[string]bool{alice: true, bob: true} {
		if n := f.notifications(user, "share_limit_near") + f.notifications(user, "share_limit_reached"); n != 0 {
			t.Fatalf("limit notification below 80%%: %d", n)
		}
	}

	f.settle(sh.ID, 0, usd("0.6"))
	f.settle(sh.ID, 0, usd("0.01"))
	for _, user := range []string{alice, bob} {
		if f.notifications(user, "share_limit_near") != 1 || f.notifications(user, "share_limit_reached") != 0 {
			t.Fatalf("near notifications for %s after crossing 80%% twice", user)
		}
	}
	if !f.settle(sh.ID, 0, usd("0.2")) || f.shareStatus(sh.ID) != statusExhausted {
		t.Fatal("share not exhausted at 106%")
	}
	f.settle(sh.ID, 0, usd("0.1"))
	for _, user := range []string{alice, bob} {
		if f.notifications(user, "share_limit_reached") != 1 {
			t.Fatalf("reached notifications for %s = %d, want 1", user, f.notifications(user, "share_limit_reached"))
		}
	}
	_, err = f.s.Admit(f.ctx, bob, sh.ID, "model-a", priced(1))
	wantErr(t, err, ErrLimitExhausted)

	f.exec(`UPDATE shares SET reserved_nano = 7 WHERE id = $1`, sh.ID)
	if err := ResetReservations(f.ctx, f.pool); err != nil {
		t.Fatal(err)
	}
	if reserved, _, _ := f.reservation(sh.ID); reserved != 0 {
		t.Fatalf("reserved after reset = %d", reserved)
	}
}

func TestAdmitUSDCapCannotCoverOrUsedUp(t *testing.T) {
	f := newFixture(t)
	alice, bob := f.user("alice"), f.user("bob")
	f.befriend(alice, bob)
	p := f.provider(alice, visibilityFriends)
	terms := f.terms()
	terms.USDLimit = usd("1")
	sh := f.share(alice, p.ID, toUser(bob), approvalAuto, terms)
	f.exec(`UPDATE shares SET spent_nano = 400000000 WHERE id = $1`, sh.ID)
	usedUp := func(err error) {
		t.Helper()
		if !errors.Is(err, ErrLimitExhausted) || errors.Is(err, ErrLimitCannotCover) {
			t.Fatalf("err = %v, want plain %v", err, ErrLimitExhausted)
		}
	}

	_, err := f.s.Admit(f.ctx, bob, sh.ID, "model-a", priced(600_000_001))
	wantErr(t, err, ErrLimitCannotCover)
	wantErr(t, err, ErrLimitExhausted)

	if _, err := f.s.Admit(f.ctx, bob, sh.ID, "model-a", priced(600_000_000)); err != nil {
		t.Fatalf("exact fit: %v", err)
	}
	_, err = f.s.Admit(f.ctx, bob, sh.ID, "model-a", priced(1))
	usedUp(err)

	f.exec(`UPDATE shares SET spent_nano = 1000000000, reserved_nano = 0 WHERE id = $1`, sh.ID)
	_, err = f.s.Admit(f.ctx, bob, sh.ID, "model-a", priced(1))
	usedUp(err)
}

func TestAdmitRequestLimitAndDefaults(t *testing.T) {
	f := newFixture(t)
	alice, bob := f.user("alice"), f.user("bob")
	f.befriend(alice, bob)
	p := f.provider(alice, visibilityFriends)
	terms := f.terms()
	terms.RequestLimit = intp(5)
	sh := f.share(alice, p.ID, toUser(bob), approvalAuto, terms)

	for i := 1; i <= 5; i++ {
		a, err := f.s.Admit(f.ctx, bob, sh.ID, "model-a", AdmitRequest{})
		if err != nil {
			t.Fatalf("request %d: %v", i, err)
		}
		if a.MaxOutputTokens != defaultMaxOutputTokens || a.ReservedNano != 0 {
			t.Fatalf("uncapped admission = %+v", a)
		}
		near, reached := f.notifications(bob, "share_limit_near"), f.notifications(bob, "share_limit_reached")
		if want := map[int][2]int{1: {0, 0}, 3: {0, 0}, 4: {1, 0}, 5: {1, 1}}[i]; i != 2 && [2]int{near, reached} != want {
			t.Fatalf("after request %d near=%d reached=%d, want %v", i, near, reached, want)
		}
	}
	if f.shareStatus(sh.ID) != statusExhausted {
		t.Fatal("share not exhausted at its request limit")
	}
	_, err := f.s.Admit(f.ctx, bob, sh.ID, "model-a", AdmitRequest{})
	wantErr(t, err, ErrLimitExhausted)

	own, err := f.s.Admit(f.ctx, alice, p.ID, "model-b", AdmitRequest{MaxOutputTokens: 8000})
	if err != nil || own.ShareID != "" || own.LenderID != alice || own.ReservedNano != 0 || own.MaxOutputTokens != 8000 ||
		string(own.Credential) != "synthetic-credential" {
		t.Fatalf("own-provider admission = %+v, %v", own, err)
	}
}

func TestAdmitReadsSubscriptionAtAdmission(t *testing.T) {
	f := newFixture(t)
	alice, bob := f.user("alice"), f.user("bob")
	f.befriend(alice, bob)
	p := f.provider(alice, visibilityFriends)
	sh := f.share(alice, p.ID, toUser(bob), approvalAuto, f.terms())

	for _, want := range []bool{true, false} {
		if _, err := f.s.updateProvider(f.ctx, alice, p.ID, providerUpdate{Subscription: &want}); err != nil {
			t.Fatal(err)
		}
		shared, err := f.s.Admit(f.ctx, bob, sh.ID, "model-a", AdmitRequest{})
		if err != nil || shared.Subscription != want {
			t.Fatalf("share admission subscription = %v, %v; want %v", shared.Subscription, err, want)
		}
		own, err := f.s.Admit(f.ctx, alice, p.ID, "model-a", AdmitRequest{})
		if err != nil || own.Subscription != want {
			t.Fatalf("own admission subscription = %v, %v; want %v", own.Subscription, err, want)
		}
	}
}

func TestConcurrentAdmitsNeverOverReserve(t *testing.T) {
	f := newFixture(t)
	alice, bob := f.user("alice"), f.user("bob")
	f.befriend(alice, bob)
	p := f.provider(alice, visibilityFriends)
	terms := f.terms()
	terms.USDLimit = usd("1")
	sh := f.share(alice, p.ID, toUser(bob), approvalAuto, terms)
	f.exec(`UPDATE shares SET spent_nano = 650000000 WHERE id = $1`, sh.ID)

	const each = 100_000_000 // room for exactly 3
	admitted := admitConcurrently(t, f.withPool(4), 20, bob, sh.ID, priced(each))
	reserved, spent, used := f.reservation(sh.ID)
	if admitted != 3 || reserved != 3*each || used != 3 || spent+reserved > 1_000_000_000 {
		t.Fatalf("admitted=%d reserved=%d spent=%d used=%d", admitted, reserved, spent, used)
	}
}

func TestSweeperAndUsableModels(t *testing.T) {
	f := newFixture(t)
	alice, bob, carol := f.user("alice"), f.user("bob"), f.user("carol")
	f.befriend(alice, bob)
	g := f.group("g", alice, carol)
	p := f.provider(alice, visibilityFriends)

	later := f.terms("model-b")
	start := f.now.Add(time.Hour)
	later.StartsAt = &start
	scheduled := f.share(alice, p.ID, toUser(bob), approvalAuto, later)
	short := f.terms()
	short.EndsAt = f.now.Add(30 * time.Minute)
	ending := f.share(alice, p.ID, toGroup(g), approvalAuto, short)
	paused := f.share(alice, p.ID, toUser(bob), approvalAuto, short)
	f.exec(`UPDATE shares SET status = 'paused' WHERE id = $1`, paused.ID)
	f.share(alice, p.ID, toUser(bob), approvalAsk, f.terms())

	ids := func(user string) string {
		models, err := f.s.UsableModels(f.ctx, user)
		if err != nil {
			t.Fatal(err)
		}
		var out []string
		for _, m := range models {
			out = append(out, m.ID)
		}
		return fmt.Sprint(out)
	}
	if got, want := ids(carol), fmt.Sprint([]string{ending.ID + "/model-a"}); got != want {
		t.Fatalf("carol models = %s, want %s", got, want)
	}
	if got, want := ids(bob), "[]"; got != want {
		t.Fatalf("bob models before start = %s, want none", got)
	}
	if got := ids(alice); got != fmt.Sprint([]string{p.ID + "/model-a", p.ID + "/model-b"}) {
		t.Fatalf("alice own models = %s", got)
	}
	f.exec(`UPDATE providers SET display_name = 'Alice Claude' WHERE id = $1`, p.ID)
	for user, own := range map[string]bool{alice: true, carol: false} {
		models, err := f.s.UsableModels(f.ctx, user)
		if err != nil {
			t.Fatal(err)
		}
		if m := models[0]; m.ProviderDisplayName != "Alice Claude" || m.Own != own || m.ProviderKind != kindAnthropic {
			t.Fatalf("%s model = %+v, want provider display name Alice Claude, own %t and kind %s", m.ID, m, own, kindAnthropic)
		}
	}

	if err := f.s.sweep(f.ctx); err != nil {
		t.Fatal(err)
	}
	if len(f.stoppedCalls()) != 0 || f.shareStatus(scheduled.ID) != statusScheduled {
		t.Fatal("sweep changed shares before their time")
	}

	f.now = f.now.Add(time.Hour)
	if got, want := ids(bob), fmt.Sprint([]string{scheduled.ID + "/model-b"}); got != want {
		t.Fatalf("bob models after start, before sweep = %s, want %s", got, want)
	}
	if err := f.s.sweep(f.ctx); err != nil {
		t.Fatal(err)
	}
	if f.shareStatus(scheduled.ID) != statusActive || f.shareStatus(ending.ID) != statusExpired || f.shareStatus(paused.ID) != statusExpired {
		t.Fatal("sweep did not start and expire shares")
	}
	calls := f.stoppedCalls()
	if len(calls) != 1 || len(calls[0]) != 2 || f.stopReason(ending.ID) != ErrShareExpired || f.stopReason(paused.ID) != ErrShareExpired {
		t.Fatalf("OnSharesStopped calls = %v, want one call with two expired shares", calls)
	}
	for user, want := range map[string]int{alice: 2, bob: 1, carol: 1} {
		if got := f.notifications(user, "share_expired"); got != want {
			t.Errorf("share_expired for %s = %d, want %d", user, got, want)
		}
	}
	if err := f.s.sweep(f.ctx); err != nil || len(f.stoppedCalls()) != 1 || f.notifications(alice, "share_expired") != 2 {
		t.Fatal("a second sweep repeated expiries")
	}
	if got := ids(carol); got != "[]" {
		t.Fatalf("carol models after expiry = %s", got)
	}
}

func TestLimitAndExpiryBodies(t *testing.T) {
	f := newFixture(t)
	alice, bob, carol := f.user("alice"), f.user("bob"), f.user("carol")
	f.exec(`UPDATE users SET display_name = initcap(handle) WHERE id IN ($1, $2, $3)`, alice, bob, carol)
	f.befriend(alice, bob)
	g := f.group("Night Shift", alice, bob, carol)
	p := f.provider(alice, visibilityFriends)
	f.exec(`UPDATE providers SET display_name = 'Mock OpenAI' WHERE id = $1`, p.ID)
	const inGroup = ` The share is with the group "Night Shift".`
	want := func(user, shareID, kind string, w ...string) {
		t.Helper()
		if got, w := f.notices(user, shareID, kind), strings.Join(w, " | "); got != w {
			t.Fatalf("%s for %s = %q, want %q", kind, user, got, w)
		}
	}

	terms := f.terms()
	terms.USDLimit = usd("1")
	direct := f.share(alice, p.ID, toUser(bob), approvalAuto, terms)
	f.settle(direct.ID, 0, usd("0.85"))
	f.settle(direct.ID, 0, usd("0.2"))
	want(alice, direct.ID, "share_limit_near", "Share limit almost used: Bob's share of your Mock OpenAI is close to its USD limit.")
	want(alice, direct.ID, "share_limit_reached", "Share limit reached: Bob's share of your Mock OpenAI reached its USD limit.")
	want(bob, direct.ID, "share_limit_near", "Share limit almost used: Your share of Mock OpenAI from Alice is close to its USD limit.")
	want(bob, direct.ID, "share_limit_reached", "Share limit reached: Your share of Mock OpenAI from Alice reached its USD limit.")
	revoke := func(id string) {
		t.Helper()
		if _, err := f.s.changeShareState(f.ctx, alice, id, actionRevoke); err != nil {
			t.Fatal(err)
		}
	}
	revoke(direct.ID)

	terms = f.terms()
	terms.RequestLimit = intp(5)
	group := f.share(alice, p.ID, toGroup(g), approvalAuto, terms)
	for range 5 {
		if _, err := f.s.Admit(f.ctx, carol, group.ID, "model-a", AdmitRequest{}); err != nil {
			t.Fatal(err)
		}
	}
	want(alice, group.ID, "share_limit_near", "Share limit almost used: The share of your Mock OpenAI is close to its request limit."+inGroup)
	want(alice, group.ID, "share_limit_reached", "Share limit reached: The share of your Mock OpenAI reached its request limit."+inGroup)
	for _, u := range []string{bob, carol} {
		want(u, group.ID, "share_limit_near", "Share limit almost used: Your share of Mock OpenAI from Alice is close to its request limit."+inGroup)
		want(u, group.ID, "share_limit_reached", "Share limit reached: Your share of Mock OpenAI from Alice reached its request limit."+inGroup)
	}
	revoke(group.ID)

	short := f.terms()
	short.EndsAt = f.now.Add(30 * time.Minute)
	direct, group = f.share(alice, p.ID, toUser(bob), approvalAuto, short), f.share(alice, p.ID, toGroup(g), approvalAuto, short)
	f.now = f.now.Add(time.Hour)
	if err := f.s.sweep(f.ctx); err != nil {
		t.Fatal(err)
	}
	want(alice, direct.ID, "share_expired", "Share expired: Bob's share of your Mock OpenAI expired.")
	want(bob, direct.ID, "share_expired", "Share expired: Your share of Mock OpenAI from Alice expired.")
	want(carol, direct.ID, "")
	want(alice, group.ID, "share_expired", "Share expired: The share of your Mock OpenAI expired."+inGroup)
	for _, u := range []string{bob, carol} {
		want(u, group.ID, "share_expired", "Share expired: Your share of Mock OpenAI from Alice expired."+inGroup)
	}
}

func TestTwinShareNoticesNameTheEnd(t *testing.T) {
	f := newFixture(t)
	alice, bob, carol := f.user("alice"), f.user("bob"), f.user("carol")
	f.exec(`UPDATE users SET display_name = initcap(handle) WHERE id IN ($1, $2, $3)`, alice, bob, carol)
	f.befriend(alice, bob)
	f.befriend(alice, carol)
	g := f.group("Night Shift", alice, bob, carol)
	p, q := f.provider(alice, visibilityFriends), f.provider(alice, visibilityFriends)
	f.exec(`UPDATE providers SET display_name = 'Mock OpenAI' WHERE id = $1`, p.ID)
	f.exec(`UPDATE providers SET display_name = 'Mock Claude' WHERE id = $1`, q.ID)
	const inGroup = ` The share is with the group "Night Shift".`
	want := func(user, shareID, kind string, w ...string) {
		t.Helper()
		if got, w := f.notices(user, shareID, kind), strings.Join(w, " | "); got != w {
			t.Fatalf("%s for %s = %q, want %q", kind, user, got, w)
		}
	}
	must := func(_ share, err error) {
		t.Helper()
		if err != nil {
			t.Fatal(err)
		}
	}
	ending := func(end time.Time, usdLimit *accounting.Money, requestLimit *int) shareTerms {
		terms := f.terms()
		terms.EndsAt, terms.USDLimit, terms.RequestLimit = end, usdLimit, requestLimit
		return terms
	}
	end := f.now.Add(48 * time.Hour)
	until := " until " + end.UTC().Format("2006-01-02 15:04") + " UTC"

	f.share(alice, p.ID, toUser(bob), approvalAuto, f.terms())
	f.share(alice, q.ID, toUser(carol), approvalAuto, f.terms())
	revoked := f.share(alice, p.ID, toUser(carol), approvalAuto, f.terms())
	must(f.s.changeShareState(f.ctx, alice, revoked.ID, actionRevoke))

	group := f.share(alice, p.ID, toGroup(g), approvalAuto, ending(end, nil, intp(5)))
	must(f.s.changeShareState(f.ctx, alice, group.ID, actionPause))
	must(f.s.changeShareState(f.ctx, alice, group.ID, actionResume))
	for range 5 {
		if _, err := f.s.Admit(f.ctx, carol, group.ID, "model-a", AdmitRequest{}); err != nil {
			t.Fatal(err)
		}
	}
	must(f.s.changeShareState(f.ctx, alice, group.ID, actionRevoke))
	want(bob, group.ID, "share_limit_near", "Share limit almost used: Your share of Mock OpenAI from Alice"+until+" is close to its request limit."+inGroup)
	want(bob, group.ID, "share_limit_reached", "Share limit reached: Your share of Mock OpenAI from Alice"+until+" reached its request limit."+inGroup)
	want(bob, group.ID, "share_changed",
		"Share paused: Alice paused your share of Mock OpenAI"+until+"."+inGroup,
		"Share resumed: Alice resumed your share of Mock OpenAI"+until+"."+inGroup,
		"Share revoked: Alice revoked your share of Mock OpenAI"+until+"."+inGroup)
	want(carol, group.ID, "share_limit_near", "Share limit almost used: Your share of Mock OpenAI from Alice is close to its request limit."+inGroup)
	want(carol, group.ID, "share_limit_reached", "Share limit reached: Your share of Mock OpenAI from Alice reached its request limit."+inGroup)
	want(carol, group.ID, "share_changed",
		"Share paused: Alice paused your share of Mock OpenAI."+inGroup,
		"Share resumed: Alice resumed your share of Mock OpenAI."+inGroup,
		"Share revoked: Alice revoked your share of Mock OpenAI."+inGroup)
	want(alice, group.ID, "share_limit_near", "Share limit almost used: The share of your Mock OpenAI is close to its request limit."+inGroup)
	want(alice, group.ID, "share_limit_reached", "Share limit reached: The share of your Mock OpenAI reached its request limit."+inGroup)

	direct := f.share(alice, p.ID, toUser(bob), approvalAuto, ending(end, usd("1"), nil))
	f.settle(direct.ID, 0, usd("0.85"))
	f.settle(direct.ID, 0, usd("0.2"))
	must(f.s.updateShare(f.ctx, alice, direct.ID, shareUpdate{SetUSDLimit: true, USDLimit: usd("5")}))
	must(f.s.changeShareState(f.ctx, alice, direct.ID, actionPause))
	must(f.s.changeShareState(f.ctx, alice, direct.ID, actionResume))
	must(f.s.changeShareState(f.ctx, alice, direct.ID, actionRevoke))
	want(bob, direct.ID, "share_limit_near", "Share limit almost used: Your share of Mock OpenAI from Alice"+until+" is close to its USD limit.")
	want(bob, direct.ID, "share_limit_reached", "Share limit reached: Your share of Mock OpenAI from Alice"+until+" reached its USD limit.")
	want(bob, direct.ID, "share_changed",
		"Share updated: Alice changed the terms of your share of Mock OpenAI.",
		"Share paused: Alice paused your share of Mock OpenAI"+until+".",
		"Share resumed: Alice resumed your share of Mock OpenAI"+until+".",
		"Share revoked: Alice revoked your share of Mock OpenAI"+until+".")
	want(alice, direct.ID, "share_limit_near", "Share limit almost used: Bob's share of your Mock OpenAI is close to its USD limit.")
	want(alice, direct.ID, "share_limit_reached", "Share limit reached: Bob's share of your Mock OpenAI reached its USD limit.")

	soon := f.now.Add(30 * time.Minute)
	expiring := f.share(alice, p.ID, toUser(bob), approvalAuto, ending(soon, nil, nil))
	both := []share{f.share(alice, p.ID, toUser(carol), approvalAuto, ending(soon, nil, nil)), f.share(alice, p.ID, toUser(carol), approvalAuto, ending(soon, nil, nil))}
	f.now = f.now.Add(time.Hour)
	if err := f.s.sweep(f.ctx); err != nil {
		t.Fatal(err)
	}
	want(bob, expiring.ID, "share_expired", "Share expired: Your share of Mock OpenAI from Alice until "+soon.UTC().Format("2006-01-02 15:04")+" UTC expired.")
	want(alice, expiring.ID, "share_expired", "Share expired: Bob's share of your Mock OpenAI expired.")
	for _, sh := range both {
		want(carol, sh.ID, "share_expired", "Share expired: Your share of Mock OpenAI from Alice expired.")
	}
}

func TestShareStartedOnceOnEveryPath(t *testing.T) {
	f := newFixture(t)
	alice, bob, carol := f.user("alice"), f.user("bob"), f.user("carol")
	f.exec(`UPDATE users SET display_name = initcap(handle) WHERE id IN ($1, $2, $3)`, alice, bob, carol)
	f.befriend(alice, bob)
	g := f.group("Night Shift", alice, bob, carol)
	p := f.provider(alice, visibilityFriends)
	f.exec(`UPDATE providers SET display_name = 'Mock OpenAI' WHERE id = $1`, p.ID)
	const started = "Share started: Your share of Mock OpenAI from Alice has started."
	const inGroup = ` The share is with the group "Night Shift".`
	want := func(user, shareID string, w ...string) {
		t.Helper()
		if got, w := f.notices(user, shareID, "share_changed"), strings.Join(w, " | "); got != w {
			t.Fatalf("share_changed for %s = %q, want %q", user, got, w)
		}
	}
	sweep := func() {
		t.Helper()
		if err := f.s.sweep(f.ctx); err != nil {
			t.Fatal(err)
		}
	}

	soon := f.terms()
	start := f.now.Add(time.Second)
	soon.StartsAt = &start
	swept := f.share(alice, p.ID, toUser(bob), approvalAuto, soon)
	group := f.share(alice, p.ID, toGroup(g), approvalAuto, soon)
	admitted := f.share(alice, p.ID, toUser(bob), approvalAuto, soon)
	updated := f.share(alice, p.ID, toUser(bob), approvalAuto, soon)
	sweep()
	want(bob, swept.ID)

	f.now = start
	for range 2 {
		if _, err := f.s.Admit(f.ctx, bob, admitted.ID, "model-a", AdmitRequest{}); err != nil {
			t.Fatal(err)
		}
	}
	if _, err := f.s.updateShare(f.ctx, alice, updated.ID, shareUpdate{SetRequestLimit: true, RequestLimit: intp(5)}); err != nil {
		t.Fatal(err)
	}
	sweep()
	sweep()

	want(bob, swept.ID, started)
	for _, u := range []string{bob, carol} {
		want(u, group.ID, started+inGroup)
	}
	want(bob, admitted.ID, started)
	want(bob, updated.ID, started, "Share updated: Alice changed the terms of your share of Mock OpenAI.")
	for _, id := range []string{swept.ID, group.ID, admitted.ID, updated.ID} {
		want(alice, id)
		if st := f.shareStatus(id); st != statusActive {
			t.Fatalf("share %s status = %s, want active", id, st)
		}
	}

	for _, action := range []string{actionPause, actionResume} {
		if _, err := f.s.changeShareState(f.ctx, alice, admitted.ID, action); err != nil {
			t.Fatal(err)
		}
	}
	sweep()
	until := " until " + soon.EndsAt.UTC().Format("2006-01-02 15:04") + " UTC"
	want(bob, admitted.ID, started, "Share paused: Alice paused your share of Mock OpenAI"+until+".",
		"Share resumed: Alice resumed your share of Mock OpenAI"+until+".")
}

// admitConcurrently runs n Admit calls at once and returns how many were admitted; any
// error other than ErrLimitExhausted fails the test.
func admitConcurrently(t *testing.T, s *Service, n int, user, id string, req AdmitRequest) int {
	t.Helper()
	ctx, cancel := context.WithTimeout(context.Background(), 30*time.Second)
	defer cancel()
	var (
		wg       sync.WaitGroup
		mu       sync.Mutex
		admitted int
		other    []error
	)
	for range n {
		wg.Add(1)
		go func() {
			defer wg.Done()
			_, err := s.Admit(ctx, user, id, "model-a", req)
			mu.Lock()
			defer mu.Unlock()
			switch {
			case err == nil:
				admitted++
			case !errors.Is(err, ErrLimitExhausted):
				other = append(other, err)
			}
		}()
	}
	wg.Wait()
	if len(other) > 0 {
		t.Fatalf("unexpected errors: %v", other)
	}
	return admitted
}

func TestConcurrentAdmitsRespectRequestLimit(t *testing.T) {
	f := newFixture(t)
	alice, bob := f.user("alice"), f.user("bob")
	f.befriend(alice, bob)
	p := f.provider(alice, visibilityFriends)
	const n = 5
	terms := f.terms()
	terms.RequestLimit = intp(n)
	sh := f.share(alice, p.ID, toUser(bob), approvalAuto, terms)

	admitted := admitConcurrently(t, f.withPool(4), 2*n, bob, sh.ID, AdmitRequest{})
	if _, _, used := f.reservation(sh.ID); admitted != n || used != n || f.shareStatus(sh.ID) != statusExhausted {
		t.Fatalf("admitted=%d requests_used=%d status=%s; want %d, %d, exhausted", admitted, used, f.shareStatus(sh.ID), n, n)
	}
}

func TestConcurrentAdmitsOnSingleConnectionPool(t *testing.T) {
	f := newFixture(t)
	alice, bob := f.user("alice"), f.user("bob")
	f.befriend(alice, bob)
	p := f.provider(alice, visibilityFriends)
	terms := f.terms()
	terms.USDLimit = usd("100")
	sh := f.share(alice, p.ID, toUser(bob), approvalAuto, terms)

	estimateQueriesTx := AdmitRequest{Estimate: func(ctx context.Context, q storage.Querier, _ string, _ int) (accounting.Money, bool) {
		var nanos int64
		if err := q.QueryRow(ctx, `SELECT $1::bigint`, int64(1000)).Scan(&nanos); err != nil {
			return accounting.Money{}, false
		}
		return accounting.FromNanos(nanos), true
	}}
	if admitted := admitConcurrently(t, f.withPool(1), 20, bob, sh.ID, estimateQueriesTx); admitted != 20 {
		t.Fatalf("admitted %d of 20", admitted)
	}
	if reserved, _, used := f.reservation(sh.ID); reserved != 20*1000 || used != 20 {
		t.Fatalf("reserved=%d used=%d", reserved, used)
	}
}

// The proxy records usage (whose FK takes a KEY SHARE lock on the share row) and settles in one
// transaction while other requests are admitted and the lender edits the share.
func TestConcurrentAdmitAndSettleDoNotDeadlock(t *testing.T) {
	f := newFixture(t)
	alice, bob := f.user("alice"), f.user("bob")
	f.befriend(alice, bob)
	p := f.provider(alice, visibilityFriends)
	terms := f.terms()
	terms.USDLimit = usd("100")
	sh := f.share(alice, p.ID, toUser(bob), approvalAuto, terms)
	s := f.withPool(8)

	const n, cost = 40, 1000
	var wg sync.WaitGroup
	errs := make(chan error, n)
	for i := range n {
		wg.Add(1)
		go func() {
			defer wg.Done()
			if i%10 == 0 {
				if _, err := s.updateShare(f.ctx, alice, sh.ID, shareUpdate{SetMaxOutputTokens: true, MaxOutputTokens: intp(100 + i)}); err != nil {
					errs <- err
					return
				}
			}
			a, err := s.Admit(f.ctx, bob, sh.ID, "model-a", priced(2*cost))
			if err != nil {
				errs <- err
				return
			}
			errs <- storage.WithTx(f.ctx, s.pool, func(tx pgx.Tx) error {
				if _, err := tx.Exec(f.ctx, `INSERT INTO usage_events (request_id, share_id, provider_id, model,
						borrower_id, lender_id, resolution, own_resource, outcome)
					VALUES ($1, $2, $3, 'model-a', $4, $5, 'unresolved_usage', false, 'completed')`,
					fmt.Sprint("settle-", i), sh.ID, p.ID, bob, alice); err != nil {
					return err
				}
				c := accounting.FromNanos(cost)
				_, err := Settle(f.ctx, tx, sh.ID, a.ReservedNano, &c)
				return err
			})
		}()
	}
	wg.Wait()
	close(errs)
	for err := range errs {
		if err != nil {
			t.Fatal(err)
		}
	}
	if reserved, spent, used := f.reservation(sh.ID); reserved != 0 || spent != n*cost || used != n {
		t.Fatalf("reserved=%d spent=%d used=%d", reserved, spent, used)
	}
}

func TestStoppedGrantsStopsWholeShares(t *testing.T) {
	f := newFixture(t)
	alice, bob := f.user("alice"), f.user("bob")
	f.befriend(alice, bob)
	p := f.provider(alice, visibilityFriends)
	q := f.provider(alice, visibilityFriends)
	newShare := func(providerID string) string {
		return f.share(alice, providerID, toUser(bob), approvalAuto, f.terms()).ID
	}

	active, paused, revoked, expired, pastEnd := newShare(p.ID), newShare(p.ID), newShare(p.ID), newShare(p.ID), newShare(p.ID)
	f.exec(`UPDATE shares SET status = 'paused' WHERE id = $1`, paused)
	f.exec(`UPDATE shares SET status = 'revoked' WHERE id = $1`, revoked)
	f.exec(`UPDATE shares SET status = 'expired' WHERE id = $1`, expired)
	f.exec(`UPDATE shares SET starts_at = $2, ends_at = $3 WHERE id = $1`, pastEnd, f.now.Add(-time.Hour), f.now)

	usdSpent, requestsUsed := newShare(p.ID), newShare(p.ID)
	f.exec(`UPDATE shares SET usd_limit_nano = 10, spent_nano = 10, status = 'exhausted' WHERE id = $1`, usdSpent)
	f.exec(`UPDATE shares SET request_limit = 1, requests_used = 1, status = 'exhausted' WHERE id = $1`, requestsUsed)

	ofDeleted := newShare(q.ID)
	f.exec(`UPDATE providers SET deleted_at = now() WHERE id = $1`, q.ID)

	var grants []Grant
	for _, id := range []string{active, paused, revoked, expired, pastEnd, usdSpent, requestsUsed, ofDeleted, "nope"} {
		grants = append(grants, Grant{id, bob})
	}
	got, removed, err := f.s.StoppedGrants(f.ctx, grants)
	if err != nil {
		t.Fatal(err)
	}
	want := map[string]error{revoked: ErrShareRevoked, expired: ErrShareExpired, pastEnd: ErrShareExpired,
		usdSpent: ErrLimitExhausted, ofDeleted: ErrShareRevoked}
	if !maps.Equal(got, want) || len(removed) != 0 {
		t.Fatalf("StoppedGrants = %v, %v; want %v and no removed grants", got, removed, want)
	}
}

func TestSettleStopsInFlightOnlyAtTheUSDCap(t *testing.T) {
	f := newFixture(t)
	alice, bob := f.user("alice"), f.user("bob")
	f.befriend(alice, bob)
	p := f.provider(alice, visibilityFriends)
	terms := f.terms()
	terms.RequestLimit = intp(1)
	sh := f.share(alice, p.ID, toUser(bob), approvalAuto, terms)
	if _, err := f.s.Admit(f.ctx, bob, sh.ID, "model-a", AdmitRequest{}); err != nil {
		t.Fatal(err)
	}
	if f.shareStatus(sh.ID) != statusExhausted {
		t.Fatal("request limit reached but share not exhausted")
	}
	if f.settle(sh.ID, 0, usd("1")) {
		t.Fatal("settling on a request-limited share without a USD cap asked to stop in-flight requests")
	}
}

func TestStoppedGrantsRemovesFormerMembers(t *testing.T) {
	f := newFixture(t)
	alice, bob, carol, dave := f.user("alice"), f.user("bob"), f.user("carol"), f.user("dave")
	f.befriend(alice, dave)
	g := f.group("g", alice, bob, carol)
	p := f.provider(alice, visibilityGroups, g)
	toG := f.share(alice, p.ID, toGroup(g), approvalAuto, f.terms()).ID
	revoked := f.share(alice, p.ID, toGroup(g), approvalAuto, f.terms()).ID
	direct := f.share(alice, p.ID, toUser(dave), approvalAuto, f.terms()).ID
	f.exec(`UPDATE shares SET status = 'revoked' WHERE id = $1`, revoked)
	f.exec(`DELETE FROM group_members WHERE group_id = $1 AND user_id = $2`, g, carol)

	shares, removed, err := f.s.StoppedGrants(f.ctx, []Grant{
		{toG, bob}, {toG, carol}, {revoked, bob}, {revoked, carol}, {direct, dave}, {"nope", bob}, {toG, "nope"},
	})
	if err != nil {
		t.Fatal(err)
	}
	if want := map[string]error{revoked: ErrShareRevoked}; !maps.Equal(shares, want) {
		t.Errorf("stopped = %v, want %v", shares, want)
	}
	if want := []Grant{{toG, carol}}; fmt.Sprint(removed) != fmt.Sprint(want) {
		t.Errorf("removed = %v, want %v", removed, want)
	}
}

func TestUsableModelsCarryTheShareTerms(t *testing.T) {
	f := newFixture(t)
	alice, bob := f.user("alice"), f.user("bob")
	f.befriend(alice, bob)
	p := f.provider(alice, visibilityFriends)
	capped := f.terms()
	capped.USDLimit = usd("12.5")
	capped.EndsAt = f.now.Add(2 * time.Hour)
	withCap := f.share(alice, p.ID, toUser(bob), approvalAuto, capped)
	uncapped := f.share(alice, p.ID, toUser(bob), approvalAuto, f.terms())

	terms := func(user string) map[string]string {
		models, err := f.s.UsableModels(f.ctx, user)
		if err != nil {
			t.Fatal(err)
		}
		out := map[string]string{}
		for _, m := range models {
			var end, limit string
			if m.EndsAt != nil {
				end = m.EndsAt.UTC().Format(time.RFC3339)
			}
			if m.USDLimit != nil {
				limit = m.USDLimit.String()
			}
			out[m.ID] = end + " " + limit
		}
		return out
	}
	if got, want := terms(bob), map[string]string{
		withCap.ID + "/model-a":  capped.EndsAt.Format(time.RFC3339) + " 12.5",
		uncapped.ID + "/model-a": f.now.Add(24*time.Hour).Format(time.RFC3339) + " ",
	}; !maps.Equal(got, want) {
		t.Fatalf("bob's models = %v, want %v", got, want)
	}
	if got, want := terms(alice), map[string]string{p.ID + "/model-a": " ", p.ID + "/model-b": " "}; !maps.Equal(got, want) {
		t.Fatalf("alice's own models = %v, want no end and no limit", got)
	}
}

// listen returns the payloads of every ts_notifications NOTIFY that run commits, in delivery order.
func (f *fixture) listen(run func()) []string {
	f.t.Helper()
	conn, err := f.pool.Acquire(f.ctx)
	if err != nil {
		f.t.Fatal(err)
	}
	defer conn.Release()
	if _, err := conn.Exec(f.ctx, "LISTEN ts_notifications"); err != nil {
		f.t.Fatal(err)
	}
	defer func() { _, _ = conn.Exec(f.ctx, "UNLISTEN ts_notifications") }()
	run()
	var payloads []string
	for {
		ctx, cancel := context.WithTimeout(f.ctx, 300*time.Millisecond)
		n, err := conn.Conn().WaitForNotification(ctx)
		cancel()
		if errors.Is(err, context.DeadlineExceeded) {
			return payloads
		}
		if err != nil {
			f.t.Fatal(err)
		}
		payloads = append(payloads, n.Payload)
	}
}

func TestGroupNoticeReachesEveryMemberOnce(t *testing.T) {
	f := newFixture(t)
	alice := f.user("alice")
	f.exec(`UPDATE users SET display_name = 'Alice' WHERE id = $1`, alice)
	f.exec(`INSERT INTO users (handle, display_name, password_hash)
		SELECT 'member' || i, 'Member ' || i, 'synthetic-hash' FROM generate_series(1, 30) i`)
	rows, err := f.pool.Query(f.ctx, `SELECT id::text FROM users WHERE handle LIKE 'member%' ORDER BY id`)
	if err != nil {
		t.Fatal(err)
	}
	members, err := pgx.CollectRows(rows, pgx.RowTo[string])
	if err != nil {
		t.Fatal(err)
	}
	g := f.group("Night Shift", alice, members...)
	twinGroup := f.group("Day Shift", alice, members[3], members[17])
	p := f.provider(alice, visibilityFriends)
	f.exec(`UPDATE providers SET display_name = 'Mock OpenAI' WHERE id = $1`, p.ID)
	twinTerms := f.terms()
	twinTerms.EndsAt = f.now.Add(48 * time.Hour)
	f.share(alice, p.ID, toGroup(twinGroup), approvalAuto, twinTerms)
	const inGroup = ` The share is with the group "Night Shift".`

	terms := f.terms()
	terms.RequestLimit = intp(1)
	var sh share
	created := f.listen(func() { sh = f.share(alice, p.ID, toGroup(g), approvalAuto, terms) })
	if want := members; !slices.Equal(created, want) {
		t.Fatalf("share_created NOTIFY payloads = %v, want %v", created, want)
	}
	crossed := f.listen(func() {
		if _, err := f.s.Admit(f.ctx, members[0], sh.ID, "model-a", AdmitRequest{}); err != nil {
			t.Fatal(err)
		}
	})
	if want := append([]string{alice}, members...); !slices.Equal(crossed, want) {
		t.Fatalf("share_limit_reached NOTIFY payloads = %v, want %v", crossed, want)
	}

	until := " until " + sh.Terms.EndsAt.UTC().Format("2006-01-02 15:04") + " UTC"
	for i, u := range members {
		end := ""
		if i == 3 || i == 17 {
			end = until
		}
		want := "Share limit reached: Your share of Mock OpenAI from Alice" + end + " reached its request limit." + inGroup
		if got := f.notices(u, sh.ID, "share_limit_reached"); got != want {
			t.Fatalf("member %d notice = %q, want %q", i, got, want)
		}
		if got, want := f.notices(u, sh.ID, "share_created"), "New share: Alice shared Mock OpenAI with you."+inGroup; got != want {
			t.Fatalf("member %d notice = %q, want %q", i, got, want)
		}
	}
	if got, want := f.notices(alice, sh.ID, ""), "Share limit reached: The share of your Mock OpenAI reached its request limit."+inGroup; got != want {
		t.Fatalf("lender notices = %q, want %q", got, want)
	}
}

// Every path that locks several share rows takes them in id order, so two such paths cannot deadlock.
func TestMultiShareUpdatesLockSharesInIDOrder(t *testing.T) {
	f := newFixture(t)
	alice, bob := f.user("alice"), f.user("bob")
	f.befriend(alice, bob)
	p, q := f.provider(alice, visibilityFriends), f.provider(alice, visibilityFriends)
	expiring := f.terms()
	expiring.EndsAt = f.now.Add(30 * time.Minute)
	first := f.share(alice, p.ID, toUser(bob), approvalAuto, expiring)
	starting := f.terms()
	start := f.now.Add(40 * time.Minute)
	starting.StartsAt = &start
	second := f.share(alice, p.ID, toUser(bob), approvalAuto, starting)
	if first.ID >= second.ID {
		t.Fatalf("share ids %s, %s are not ascending", first.ID, second.ID)
	}
	// Non-HOT updates move first's row and index entries behind second's, so a scan meets second first.
	f.exec(`UPDATE shares SET provider_id = $2 WHERE id = $1`, first.ID, q.ID)
	f.exec(`UPDATE shares SET provider_id = $2 WHERE id = $1`, first.ID, p.ID)
	f.now = f.now.Add(time.Hour)

	steps := []struct {
		name string
		run  func() error
	}{
		{"RevokeDirectShares", func() error {
			tx, err := f.pool.Begin(f.ctx)
			if err != nil {
				return err
			}
			defer func() { _ = tx.Rollback(f.ctx) }()
			return f.s.RevokeDirectShares(f.ctx, tx, alice, bob)
		}},
		{"sweep", func() error { return f.s.sweep(f.ctx) }},
	}
	for _, step := range steps {
		holder, err := f.pool.Begin(f.ctx)
		if err != nil {
			t.Fatal(err)
		}
		if _, err := holder.Exec(f.ctx, `SELECT 1 FROM shares WHERE id = $1 FOR NO KEY UPDATE`, first.ID); err != nil {
			t.Fatal(err)
		}
		done := make(chan error, 1)
		go func() { done <- step.run() }()
		f.waitForLockWaiter()
		_, held := f.pool.Exec(f.ctx, `SELECT 1 FROM shares WHERE id = $1 FOR NO KEY UPDATE NOWAIT`, second.ID)
		_ = holder.Rollback(f.ctx)
		if err := <-done; err != nil {
			t.Fatalf("%s: %v", step.name, err)
		}
		if held != nil {
			t.Fatalf("%s held the higher share id while waiting for the lower: %v", step.name, held)
		}
	}
	if f.shareStatus(first.ID) != statusExpired || f.shareStatus(second.ID) != statusActive {
		t.Fatalf("statuses = %s, %s; want expired, active", f.shareStatus(first.ID), f.shareStatus(second.ID))
	}
}
