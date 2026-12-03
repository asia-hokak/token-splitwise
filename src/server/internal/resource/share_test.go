package resource

import (
	"fmt"
	"slices"
	"testing"
	"time"

	"github.com/asia-hokak/token-splitwise/server/internal/accounting"
)

func TestCreateShareRules(t *testing.T) {
	f := newFixture(t)
	alice, bob, carol, dave := f.user("alice"), f.user("bob"), f.user("carol"), f.user("dave")
	f.befriend(alice, bob)
	mine := f.group("mine", alice, carol, dave)
	theirs := f.group("theirs", carol)
	p := f.provider(alice, VisibilityPrivate)
	bobs := f.provider(bob, VisibilityPrivate)

	create := func(lender, providerID string, g Grantee, t ShareTerms) error {
		_, err := f.s.CreateShare(f.ctx, lender, ShareCreate{ProviderID: providerID, Grantee: g, ApprovalMode: ApprovalAuto, Terms: t})
		return err
	}
	wantErr(t, create(alice, p.ID, toUser(carol), f.terms()), ErrForbidden)
	wantErr(t, create(alice, p.ID, toUser(alice), f.terms()), ErrForbidden)
	wantErr(t, create(alice, p.ID, toUser("0190f1c2-0000-7000-8000-000000000009"), f.terms()), ErrForbidden)
	wantErr(t, create(alice, p.ID, toGroup(theirs), f.terms()), ErrNotFound)
	wantErr(t, create(alice, bobs.ID, toUser(bob), f.terms()), ErrNotFound)
	wantFields(t, create(alice, p.ID, toUser(bob), f.terms("model-z")), "models")
	past := f.terms()
	past.EndsAt = f.now.Add(-time.Minute)
	wantFields(t, create(alice, p.ID, toUser(bob), past), "ends_at")
	zero := f.terms()
	zero.USDLimit = usd("0")
	wantFields(t, create(alice, p.ID, toUser(bob), zero), "usd_limit")
	wantFields(t, create(alice, p.ID, Grantee{Type: "team", ID: bob}, f.terms()), "grantee.type")

	sh := f.share(alice, p.ID, toUser(bob), ApprovalAuto, f.terms())
	if sh.Status != StatusActive || sh.Lender.ID != alice || sh.Grantee.ID != bob || sh.Grantee.DisplayName != "bob" ||
		!sh.Terms.StartsAt.Equal(f.now) {
		t.Fatalf("direct share = %+v", sh)
	}
	later := f.terms()
	start := f.now.Add(time.Hour)
	later.StartsAt = &start
	if sh := f.share(alice, p.ID, toGroup(mine), ApprovalAsk, later); sh.Status != StatusScheduled || sh.Grantee.DisplayName != "mine" {
		t.Fatalf("future group share = %+v", sh)
	}
	for user, want := range map[string]int{bob: 1, carol: 1, dave: 1, alice: 0} {
		if got := f.notifications(user, "share_created"); got != want {
			t.Errorf("share_created for %s = %d, want %d", user, got, want)
		}
	}
}

func TestShareStateMachine(t *testing.T) {
	f := newFixture(t)
	alice, bob := f.user("alice"), f.user("bob")
	f.befriend(alice, bob)
	p := f.provider(alice, VisibilityPrivate)

	statuses := []string{StatusScheduled, StatusActive, StatusPaused, StatusExpired, StatusRevoked, StatusExhausted}
	want := map[string]map[string]string{ // action -> from -> to ("" = ErrConflict)
		ActionPause:  {StatusActive: StatusPaused},
		ActionResume: {StatusPaused: StatusActive},
		ActionRevoke: {StatusScheduled: StatusRevoked, StatusActive: StatusRevoked, StatusPaused: StatusRevoked, StatusExhausted: StatusRevoked},
	}
	for _, action := range []string{ActionPause, ActionResume, ActionRevoke} {
		for _, from := range statuses {
			t.Run(action+" "+from, func(t *testing.T) {
				sh := f.share(alice, p.ID, toUser(bob), ApprovalAuto, f.terms())
				f.exec(`UPDATE shares SET status = $2 WHERE id = $1`, sh.ID, from)
				before := len(f.stoppedCalls())
				got, err := f.s.ChangeShareState(f.ctx, alice, sh.ID, action)
				to := want[action][from]
				if to == "" {
					wantErr(t, err, ErrConflict)
					if f.shareStatus(sh.ID) != from {
						t.Fatal("status changed on a refused transition")
					}
					return
				}
				if err != nil || got.Status != to {
					t.Fatalf("got %q, %v; want %q", got.Status, err, to)
				}
				calls := f.stoppedCalls()[before:]
				if action == ActionRevoke && (len(calls) != 1 || fmt.Sprint(calls[0]) != fmt.Sprint([]string{sh.ID}) ||
					f.stopReason(sh.ID) != ErrShareRevoked) {
					t.Fatalf("OnSharesStopped calls = %v, reason %v", calls, f.stopReason(sh.ID))
				}
				if action != ActionRevoke && len(calls) != 0 {
					t.Fatalf("OnSharesStopped called on %s", action)
				}
			})
		}
	}

	t.Run("resume follows the period and limits", func(t *testing.T) {
		later := f.terms()
		start := f.now.Add(time.Hour)
		later.StartsAt = &start
		sh := f.share(alice, p.ID, toUser(bob), ApprovalAuto, later)
		f.exec(`UPDATE shares SET status = 'paused' WHERE id = $1`, sh.ID)
		if got, _ := f.s.ChangeShareState(f.ctx, alice, sh.ID, ActionResume); got.Status != StatusScheduled {
			t.Fatalf("resume before start = %q", got.Status)
		}
		capped := f.terms()
		capped.RequestLimit = intp(1)
		sh = f.share(alice, p.ID, toUser(bob), ApprovalAuto, capped)
		f.exec(`UPDATE shares SET status = 'paused', requests_used = 1 WHERE id = $1`, sh.ID)
		if got, _ := f.s.ChangeShareState(f.ctx, alice, sh.ID, ActionResume); got.Status != StatusExhausted {
			t.Fatalf("resume with used-up limit = %q", got.Status)
		}
	})

	t.Run("unknown action", func(t *testing.T) {
		sh := f.share(alice, p.ID, toUser(bob), ApprovalAuto, f.terms())
		_, err := f.s.ChangeShareState(f.ctx, alice, sh.ID, "delete")
		wantErr(t, err, ErrNotFound)
	})

	if got := f.notifications(bob, "share_changed"); got == 0 {
		t.Fatal("no share_changed notifications")
	}
}

func TestShareAccessIsScoped(t *testing.T) {
	f := newFixture(t)
	alice, bob, carol, dave := f.user("alice"), f.user("bob"), f.user("carol"), f.user("dave")
	f.befriend(alice, bob)
	g := f.group("g", alice, carol)
	p := f.provider(alice, VisibilityPrivate)
	direct := f.share(alice, p.ID, toUser(bob), ApprovalAuto, f.terms())
	group := f.share(alice, p.ID, toGroup(g), ApprovalAuto, f.terms())

	for _, c := range []struct {
		user, share string
		visible     bool
	}{
		{alice, direct.ID, true}, {bob, direct.ID, true}, {carol, direct.ID, false}, {dave, direct.ID, false},
		{alice, group.ID, true}, {carol, group.ID, true}, {bob, group.ID, false}, {dave, group.ID, false},
	} {
		_, err := f.s.GetShare(f.ctx, c.user, c.share)
		if c.visible && err != nil || !c.visible && err != ErrNotFound {
			t.Errorf("GetShare(%s, %s) = %v, visible %v", c.user, c.share, err, c.visible)
		}
	}
	for _, user := range []string{bob, carol, dave} {
		_, err := f.s.UpdateShare(f.ctx, user, direct.ID, ShareUpdate{SetRequestLimit: true, RequestLimit: intp(5)})
		wantErr(t, err, ErrNotFound)
		for _, action := range []string{ActionPause, ActionResume, ActionRevoke} {
			_, err = f.s.ChangeShareState(f.ctx, user, direct.ID, action)
			wantErr(t, err, ErrNotFound)
		}
	}
	if f.shareStatus(direct.ID) != StatusActive {
		t.Fatal("a non-lender changed the share's state")
	}
	if list, err := f.s.ListShares(f.ctx, bob, "", 50, ""); err != nil || len(list) != 0 {
		t.Fatalf("bob lists alice's shares: %v, %v", list, err)
	}
	f.exec(`DELETE FROM group_members WHERE group_id = $1 AND user_id = $2`, g, carol)
	_, err := f.s.GetShare(f.ctx, carol, group.ID)
	wantErr(t, err, ErrNotFound)

	list, err := f.s.ListShares(f.ctx, alice, StatusActive, 50, "")
	if err != nil || len(list) != 2 || list[0].ID != group.ID {
		t.Fatalf("ListShares = %v, %v", list, err)
	}
	_, err = f.s.ListShares(f.ctx, alice, "gone", 50, "")
	wantFields(t, err, "status")
}

func TestUpdateShare(t *testing.T) {
	f := newFixture(t)
	alice, bob := f.user("alice"), f.user("bob")
	f.befriend(alice, bob)
	p := f.provider(alice, VisibilityPrivate)
	capped := f.terms()
	capped.USDLimit = usd("1")
	sh := f.share(alice, p.ID, toUser(bob), ApprovalAuto, capped)
	f.exec(`UPDATE shares SET status = 'exhausted', spent_nano = 1000000000 WHERE id = $1`, sh.ID)

	got, err := f.s.UpdateShare(f.ctx, alice, sh.ID, ShareUpdate{SetUSDLimit: true, USDLimit: usd("2")})
	if err != nil || got.Status != StatusActive || got.Terms.USDLimit.String() != "2" {
		t.Fatalf("raise limit = %+v, %v", got, err)
	}
	got, err = f.s.UpdateShare(f.ctx, alice, sh.ID, ShareUpdate{SetUSDLimit: true, USDLimit: usd("0.5")})
	if err != nil || got.Status != StatusExhausted {
		t.Fatalf("lower limit below spend = %q, %v", got.Status, err)
	}
	got, err = f.s.UpdateShare(f.ctx, alice, sh.ID, ShareUpdate{SetUSDLimit: true})
	if err != nil || got.Status != StatusActive || got.Terms.USDLimit != nil {
		t.Fatalf("remove limit = %+v, %v", got, err)
	}
	ask, models := ApprovalAsk, []string{"model-a", "model-b"}
	got, err = f.s.UpdateShare(f.ctx, alice, sh.ID, ShareUpdate{ApprovalMode: &ask, Models: models,
		SetMaxOutputTokens: true, MaxOutputTokens: intp(100)})
	if err != nil || got.ApprovalMode != ApprovalAsk || len(got.Terms.Models) != 2 || *got.Terms.MaxOutputTokens != 100 {
		t.Fatalf("mode/models = %+v, %v", got, err)
	}

	_, err = f.s.UpdateShare(f.ctx, alice, sh.ID, ShareUpdate{Models: []string{"model-z"}})
	wantFields(t, err, "models")
	past := f.now.Add(-time.Minute)
	_, err = f.s.UpdateShare(f.ctx, alice, sh.ID, ShareUpdate{EndsAt: &past})
	wantFields(t, err, "ends_at")
	_, err = f.s.UpdateShare(f.ctx, alice, sh.ID, ShareUpdate{SetRequestLimit: true, RequestLimit: intp(0)})
	wantFields(t, err, "request_limit")

	for _, terminal := range []string{StatusRevoked, StatusExpired} {
		f.exec(`UPDATE shares SET status = $2 WHERE id = $1`, sh.ID, terminal)
		_, err = f.s.UpdateShare(f.ctx, alice, sh.ID, ShareUpdate{SetRequestLimit: true, RequestLimit: intp(5)})
		wantErr(t, err, ErrConflict)
	}
	if got := f.notifications(bob, "share_changed"); got != 4 {
		t.Fatalf("share_changed for bob = %d, want 4", got)
	}
}

func TestRevokerAndProviderDelete(t *testing.T) {
	f := newFixture(t)
	alice, bob, carol := f.user("alice"), f.user("bob"), f.user("carol")
	f.befriend(alice, bob)
	f.befriend(alice, carol)
	g := f.group("g", alice, bob)
	p := f.provider(alice, VisibilityFriends)
	q := f.provider(alice, VisibilityFriends)

	toBob := f.share(alice, p.ID, toUser(bob), ApprovalAuto, f.terms())
	toCarol := f.share(alice, p.ID, toUser(carol), ApprovalAuto, f.terms())
	toGroupShare := f.share(alice, p.ID, toGroup(g), ApprovalAuto, f.terms())
	other := f.share(alice, q.ID, toUser(bob), ApprovalAuto, f.terms())

	tx, err := f.pool.Begin(f.ctx)
	if err != nil {
		t.Fatal(err)
	}
	if err := f.s.RevokeDirectShares(f.ctx, tx, bob, alice); err != nil {
		t.Fatal(err)
	}
	if err := tx.Commit(f.ctx); err != nil {
		t.Fatal(err)
	}
	for id, want := range map[string]string{toBob.ID: StatusRevoked, other.ID: StatusRevoked, toCarol.ID: StatusActive, toGroupShare.ID: StatusActive} {
		if got := f.shareStatus(id); got != want {
			t.Errorf("after RevokeDirectShares %s = %s, want %s", id, got, want)
		}
	}

	tx, _ = f.pool.Begin(f.ctx)
	if err := f.s.RevokeGroupShares(f.ctx, tx, g, alice); err != nil {
		t.Fatal(err)
	}
	if err := tx.Commit(f.ctx); err != nil {
		t.Fatal(err)
	}
	if f.shareStatus(toGroupShare.ID) != StatusRevoked {
		t.Fatal("group share not revoked")
	}
	if len(f.stoppedCalls()) != 0 {
		t.Fatal("revoker called OnSharesStopped; the proxy watchdog owns that")
	}

	pending, err := f.s.CreateShareRequest(f.ctx, carol, ShareRequestCreate{ProviderID: p.ID, Terms: f.terms()})
	if err != nil {
		t.Fatal(err)
	}
	if err := f.s.DeleteProvider(f.ctx, alice, p.ID); err != nil {
		t.Fatal(err)
	}
	var ct, nonce []byte
	var version int
	if err := f.pool.QueryRow(f.ctx, `SELECT credential_ciphertext, credential_nonce, credential_key_version
		FROM providers WHERE id = $1`, p.ID).Scan(&ct, &nonce, &version); err != nil {
		t.Fatal(err)
	}
	if _, err := f.s.sealer.Open(p.ID, ct, nonce, version); err == nil || len(ct) != 1 {
		t.Fatalf("deleted provider keeps a usable credential (%d bytes)", len(ct))
	}
	calls := f.stoppedCalls()
	if len(calls) != 1 || fmt.Sprint(calls[0]) != fmt.Sprint([]string{toCarol.ID}) || f.stopReason(toCarol.ID) != ErrShareRevoked {
		t.Fatalf("OnSharesStopped calls after delete = %v, reason %v; want one call with %s, revoked",
			calls, f.stopReason(toCarol.ID), toCarol.ID)
	}
	if f.shareStatus(toCarol.ID) != StatusRevoked {
		t.Fatal("share of a deleted provider still active")
	}
	got, err := f.s.ListShareRequests(f.ctx, carol, "outgoing", "", 50, "")
	if err != nil || len(got) != 1 || got[0].ID != pending.ID || got[0].Status != RequestDeclined {
		t.Fatalf("open request after delete = %+v, %v", got, err)
	}
	if f.notifications(carol, "share_changed") != 1 || f.notifications(carol, "share_request_decided") != 1 {
		t.Fatal("carol not notified of the deletion")
	}
}

func TestLeavingAGroupHidesTheLendersProviders(t *testing.T) {
	f := newFixture(t)
	alice, bob, carol := f.user("alice"), f.user("bob"), f.user("carol")
	g := f.group("g", carol, alice, bob)
	p := f.provider(alice, VisibilityGroups, g)
	visible := func() bool {
		list, err := f.s.Borrow(f.ctx, bob, "", 50, "")
		if err != nil {
			t.Fatal(err)
		}
		return slices.ContainsFunc(list, func(b Borrowable) bool { return b.Provider.ID == p.ID })
	}
	if !visible() {
		t.Fatal("control: bob does not see the group provider")
	}

	tx, err := f.pool.Begin(f.ctx)
	if err != nil {
		t.Fatal(err)
	}
	if _, err := tx.Exec(f.ctx, `DELETE FROM group_members WHERE group_id = $1 AND user_id = $2`, g, alice); err != nil {
		t.Fatal(err)
	}
	if err := f.s.RevokeGroupShares(f.ctx, tx, g, alice); err != nil {
		t.Fatal(err)
	}
	if err := tx.Commit(f.ctx); err != nil {
		t.Fatal(err)
	}
	if visible() {
		t.Fatal("bob still sees the provider of a lender who left the group")
	}
	if got, err := f.s.GetProvider(f.ctx, alice, p.ID); err != nil || len(got.VisibleGroupIDs) != 0 {
		t.Fatalf("provider after leaving = %+v, %v", got, err)
	}
}

func TestShareRemaining(t *testing.T) {
	const maxNanos = int64(1<<63 - 1)
	tests := []struct {
		limit, spent, reserved int64
		want                   int64
	}{
		{10, 3, 2, 5},
		{10, 8, 5, 0},
		{1, maxNanos, maxNanos, 0}, // unchecked int64 math wraps this to a large positive number
		{maxNanos, 0, 0, maxNanos},
	}
	for _, tt := range tests {
		limit := accounting.FromNanos(tt.limit)
		sh := Share{Terms: ShareTerms{USDLimit: &limit}, Spent: accounting.FromNanos(tt.spent), Reserved: accounting.FromNanos(tt.reserved)}
		if got, ok := sh.Remaining(); !ok || got.Nanos() != tt.want {
			t.Errorf("Remaining(%d - %d - %d) = %d, %v; want %d", tt.limit, tt.spent, tt.reserved, got.Nanos(), ok, tt.want)
		}
	}
	if _, ok := (Share{}).Remaining(); ok {
		t.Error("uncapped share reports a remaining amount")
	}
}

// DeleteProvider and UpdateProvider lock the provider, then its shares and requests. While another
// transaction holds the provider, every path must wait for it without already holding the row.
func TestProviderIsLockedBeforeItsSharesAndRequests(t *testing.T) {
	f := newFixture(t)
	alice, bob := f.user("alice"), f.user("bob")
	f.befriend(alice, bob)
	p := f.provider(alice, VisibilityFriends)
	sh := f.share(alice, p.ID, toUser(bob), ApprovalAuto, f.terms())
	req, err := f.s.CreateShareRequest(f.ctx, bob, ShareRequestCreate{ProviderID: p.ID, Terms: f.terms()})
	if err != nil {
		t.Fatal(err)
	}

	steps := []struct {
		name, table, row string
		run              func() error
	}{
		{"UpdateShare", "shares", sh.ID, func() error {
			_, err := f.s.UpdateShare(f.ctx, alice, sh.ID, ShareUpdate{Models: []string{"model-b"}})
			return err
		}},
		{"CounterShareRequest", "share_requests", req.ID, func() error {
			_, err := f.s.CounterShareRequest(f.ctx, alice, req.ID, f.terms("model-b"))
			return err
		}},
		{"AcceptShareRequest", "share_requests", req.ID, func() error {
			_, err := f.s.AcceptShareRequest(f.ctx, bob, req.ID)
			return err
		}},
	}
	for _, step := range steps {
		holder, err := f.pool.Begin(f.ctx)
		if err != nil {
			t.Fatal(err)
		}
		if _, err := holder.Exec(f.ctx, `SELECT 1 FROM providers WHERE id = $1 FOR NO KEY UPDATE`, p.ID); err != nil {
			t.Fatal(err)
		}
		done := make(chan error, 1)
		go func() { done <- step.run() }()
		f.waitForLockWaiter()

		probe, err := f.pool.Begin(f.ctx)
		if err != nil {
			t.Fatal(err)
		}
		_, held := probe.Exec(f.ctx, `SELECT 1 FROM `+step.table+` WHERE id = $1 FOR NO KEY UPDATE NOWAIT`, step.row)
		_ = probe.Rollback(f.ctx)
		_ = holder.Rollback(f.ctx)
		if err := <-done; err != nil {
			t.Fatalf("%s: %v", step.name, err)
		}
		if held != nil {
			t.Fatalf("%s held its %s row while waiting for the provider: %v", step.name, step.table, held)
		}
	}
}

func (f *fixture) waitForLockWaiter() {
	f.t.Helper()
	for deadline := time.Now().Add(5 * time.Second); time.Now().Before(deadline); time.Sleep(10 * time.Millisecond) {
		var n int
		if err := f.pool.QueryRow(f.ctx, `SELECT count(*) FROM pg_stat_activity
			WHERE datname = current_database() AND wait_event_type = 'Lock'`).Scan(&n); err != nil {
			f.t.Fatal(err)
		}
		if n > 0 {
			return
		}
	}
	f.t.Fatal("no transaction started waiting for the provider lock")
}
