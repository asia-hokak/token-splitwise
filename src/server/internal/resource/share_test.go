package resource

import (
	"fmt"
	"slices"
	"strings"
	"testing"
	"time"

	"github.com/jackc/pgx/v5"

	"github.com/asia-hokak/token-splitwise/server/internal/accounting"
	"github.com/asia-hokak/token-splitwise/server/internal/storage"
)

func TestCreateShareRules(t *testing.T) {
	f := newFixture(t)
	alice, bob, carol, dave := f.user("alice"), f.user("bob"), f.user("carol"), f.user("dave")
	f.befriend(alice, bob)
	mine := f.group("mine", alice, carol, dave)
	theirs := f.group("theirs", carol)
	p := f.provider(alice, visibilityPrivate)
	bobs := f.provider(bob, visibilityPrivate)

	create := func(lender, providerID string, g granteeRef, t shareTerms) error {
		_, err := f.s.createShare(f.ctx, lender, shareCreate{ProviderID: providerID, Grantee: g, ApprovalMode: approvalAuto, Terms: t})
		return err
	}
	wantErr(t, create(alice, p.ID, toUser(carol), f.terms()), errForbidden)
	wantErr(t, create(alice, p.ID, toUser(alice), f.terms()), errForbidden)
	wantErr(t, create(alice, p.ID, toUser("0190f1c2-0000-7000-8000-000000000009"), f.terms()), errForbidden)
	wantErr(t, create(alice, p.ID, toGroup(theirs), f.terms()), ErrNotFound)
	wantErr(t, create(alice, bobs.ID, toUser(bob), f.terms()), ErrNotFound)
	wantFields(t, create(alice, p.ID, toUser(bob), f.terms("model-z")), "models")
	past := f.terms()
	past.EndsAt = f.now.Add(-time.Minute)
	wantFields(t, create(alice, p.ID, toUser(bob), past), "ends_at")
	zero := f.terms()
	zero.USDLimit = usd("0")
	wantFields(t, create(alice, p.ID, toUser(bob), zero), "usd_limit")
	wantFields(t, create(alice, p.ID, granteeRef{Type: "team", ID: bob}, f.terms()), "grantee.type")

	sh := f.share(alice, p.ID, toUser(bob), approvalAuto, f.terms())
	if sh.Status != statusActive || sh.Lender.ID != alice || sh.Grantee.ID != bob || sh.Grantee.DisplayName != "bob" ||
		!sh.Terms.StartsAt.Equal(f.now) {
		t.Fatalf("direct share = %+v", sh)
	}
	later := f.terms()
	start := f.now.Add(time.Hour)
	later.StartsAt = &start
	if sh := f.share(alice, p.ID, toGroup(mine), approvalAsk, later); sh.Status != statusScheduled || sh.Grantee.DisplayName != "mine" {
		t.Fatalf("future group share = %+v", sh)
	}
	for user, want := range map[string]int{bob: 1, carol: 1, dave: 1, alice: 0} {
		if got := f.notifications(user, "share_created"); got != want {
			t.Errorf("share_created for %s = %d, want %d", user, got, want)
		}
	}
}

func TestShareCreatedBodies(t *testing.T) {
	f := newFixture(t)
	alice, bob, carol := f.user("alice"), f.user("bob"), f.user("carol")
	f.exec(`UPDATE users SET display_name = initcap(handle) WHERE id IN ($1, $2, $3)`, alice, bob, carol)
	f.befriend(alice, bob)
	g := f.group("Night Shift", alice, bob, carol)
	p := f.provider(alice, visibilityFriends)
	f.exec(`UPDATE providers SET display_name = 'Mock OpenAI' WHERE id = $1`, p.ID)
	want := func(user, shareID, w string) {
		t.Helper()
		if got := f.notices(user, shareID, "share_created"); got != w {
			t.Errorf("notices = %q, want %q", got, w)
		}
	}
	const created = "New share: Alice shared Mock OpenAI with you."

	direct := f.share(alice, p.ID, toUser(bob), approvalAuto, f.terms())
	want(bob, direct.ID, created)
	want(alice, direct.ID, "")

	group := f.share(alice, p.ID, toGroup(g), approvalAuto, f.terms())
	for _, u := range []string{bob, carol} {
		want(u, group.ID, created+` The share is with the group "Night Shift".`)
	}
	want(alice, group.ID, "")

	r, err := f.s.createShareRequest(f.ctx, bob, shareRequestCreate{ProviderID: p.ID, Terms: f.terms()})
	if err != nil {
		t.Fatal(err)
	}
	if r, err = f.s.acceptShareRequest(f.ctx, alice, r.ID); err != nil {
		t.Fatal(err)
	}
	want(bob, r.ShareID, created)
	want(alice, r.ShareID, "")

	start := time.Date(2099, 12, 5, 17, 0, 30, 0, time.FixedZone("UTC+8", 8*3600))
	later := shareTerms{StartsAt: &start, EndsAt: start.Add(24 * time.Hour), Models: []string{"model-a"}}
	const starting = "New share: Alice shared Mock OpenAI with you, starting 2099-12-05 09:00 UTC."
	const ask = "New share: Alice shared Mock OpenAI with you; ask for access with /borrow or on the Borrow page."
	want(bob, f.share(alice, p.ID, toUser(bob), approvalAuto, later).ID, starting)
	want(bob, f.share(alice, p.ID, toUser(bob), approvalAsk, f.terms()).ID, ask)
	want(bob, f.share(alice, p.ID, toUser(bob), approvalAsk, later).ID, ask)
	group = f.share(alice, p.ID, toGroup(g), approvalAsk, f.terms())
	for _, u := range []string{bob, carol} {
		want(u, group.ID, ask+` The share is with the group "Night Shift".`)
	}

	if r, err = f.s.createShareRequest(f.ctx, bob, shareRequestCreate{ProviderID: p.ID, Terms: later}); err != nil {
		t.Fatal(err)
	}
	if r, err = f.s.acceptShareRequest(f.ctx, alice, r.ID); err != nil {
		t.Fatal(err)
	}
	want(bob, r.ShareID, starting)
}

func TestShareStateMachine(t *testing.T) {
	f := newFixture(t)
	alice, bob := f.user("alice"), f.user("bob")
	f.befriend(alice, bob)
	p := f.provider(alice, visibilityPrivate)

	statuses := []string{statusScheduled, statusActive, statusPaused, statusExpired, statusRevoked, statusExhausted}
	want := map[string]map[string]string{ // action -> from -> to ("" = errConflict)
		actionPause:  {statusActive: statusPaused},
		actionResume: {statusPaused: statusActive},
		actionRevoke: {statusScheduled: statusRevoked, statusActive: statusRevoked, statusPaused: statusRevoked, statusExhausted: statusRevoked},
	}
	for _, action := range []string{actionPause, actionResume, actionRevoke} {
		for _, from := range statuses {
			t.Run(action+" "+from, func(t *testing.T) {
				sh := f.share(alice, p.ID, toUser(bob), approvalAuto, f.terms())
				f.exec(`UPDATE shares SET status = $2 WHERE id = $1`, sh.ID, from)
				before := len(f.stoppedCalls())
				got, err := f.s.changeShareState(f.ctx, alice, sh.ID, action)
				to := want[action][from]
				if to == "" {
					wantErr(t, err, errConflict)
					if f.shareStatus(sh.ID) != from {
						t.Fatal("status changed on a refused transition")
					}
					return
				}
				if err != nil || got.Status != to {
					t.Fatalf("got %q, %v; want %q", got.Status, err, to)
				}
				calls := f.stoppedCalls()[before:]
				if action == actionRevoke && (len(calls) != 1 || fmt.Sprint(calls[0]) != fmt.Sprint([]string{sh.ID}) ||
					f.stopReason(sh.ID) != ErrShareRevoked) {
					t.Fatalf("OnSharesStopped calls = %v, reason %v", calls, f.stopReason(sh.ID))
				}
				if action != actionRevoke && len(calls) != 0 {
					t.Fatalf("OnSharesStopped called on %s", action)
				}
			})
		}
	}

	t.Run("resume follows the period and limits", func(t *testing.T) {
		later := f.terms()
		start := f.now.Add(time.Hour)
		later.StartsAt = &start
		sh := f.share(alice, p.ID, toUser(bob), approvalAuto, later)
		f.exec(`UPDATE shares SET status = 'paused' WHERE id = $1`, sh.ID)
		if got, _ := f.s.changeShareState(f.ctx, alice, sh.ID, actionResume); got.Status != statusScheduled {
			t.Fatalf("resume before start = %q", got.Status)
		}
		capped := f.terms()
		capped.RequestLimit = intp(1)
		sh = f.share(alice, p.ID, toUser(bob), approvalAuto, capped)
		f.exec(`UPDATE shares SET status = 'paused', requests_used = 1 WHERE id = $1`, sh.ID)
		if got, _ := f.s.changeShareState(f.ctx, alice, sh.ID, actionResume); got.Status != statusExhausted {
			t.Fatalf("resume with used-up limit = %q", got.Status)
		}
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
	p := f.provider(alice, visibilityPrivate)
	direct := f.share(alice, p.ID, toUser(bob), approvalAuto, f.terms())
	group := f.share(alice, p.ID, toGroup(g), approvalAuto, f.terms())

	for _, c := range []struct {
		user, share string
		visible     bool
	}{
		{alice, direct.ID, true}, {bob, direct.ID, true}, {carol, direct.ID, false}, {dave, direct.ID, false},
		{alice, group.ID, true}, {carol, group.ID, true}, {bob, group.ID, false}, {dave, group.ID, false},
	} {
		_, err := f.s.getShare(f.ctx, c.user, c.share)
		if c.visible && err != nil || !c.visible && err != ErrNotFound {
			t.Errorf("GetShare(%s, %s) = %v, visible %v", c.user, c.share, err, c.visible)
		}
	}
	for _, user := range []string{bob, carol, dave} {
		_, err := f.s.updateShare(f.ctx, user, direct.ID, shareUpdate{SetRequestLimit: true, RequestLimit: intp(5)})
		wantErr(t, err, ErrNotFound)
		for _, action := range []string{actionPause, actionResume, actionRevoke} {
			_, err = f.s.changeShareState(f.ctx, user, direct.ID, action)
			wantErr(t, err, ErrNotFound)
		}
	}
	if f.shareStatus(direct.ID) != statusActive {
		t.Fatal("a non-lender changed the share's state")
	}
	if list, err := f.s.listShares(f.ctx, bob, "", 50, ""); err != nil || len(list) != 0 {
		t.Fatalf("bob lists alice's shares: %v, %v", list, err)
	}
	f.exec(`DELETE FROM group_members WHERE group_id = $1 AND user_id = $2`, g, carol)
	_, err := f.s.getShare(f.ctx, carol, group.ID)
	wantErr(t, err, ErrNotFound)

	list, err := f.s.listShares(f.ctx, alice, statusActive, 50, "")
	if err != nil || len(list) != 2 || list[0].ID != group.ID {
		t.Fatalf("ListShares = %v, %v", list, err)
	}
	_, err = f.s.listShares(f.ctx, alice, "gone", 50, "")
	wantFields(t, err, "status")
}

func TestUpdateShare(t *testing.T) {
	f := newFixture(t)
	alice, bob := f.user("alice"), f.user("bob")
	f.befriend(alice, bob)
	p := f.provider(alice, visibilityPrivate)
	capped := f.terms()
	capped.USDLimit = usd("1")
	sh := f.share(alice, p.ID, toUser(bob), approvalAuto, capped)
	f.exec(`UPDATE shares SET status = 'exhausted', spent_nano = 1000000000 WHERE id = $1`, sh.ID)

	got, err := f.s.updateShare(f.ctx, alice, sh.ID, shareUpdate{SetUSDLimit: true, USDLimit: usd("2")})
	if err != nil || got.Status != statusActive || got.Terms.USDLimit.String() != "2" {
		t.Fatalf("raise limit = %+v, %v", got, err)
	}
	got, err = f.s.updateShare(f.ctx, alice, sh.ID, shareUpdate{SetUSDLimit: true, USDLimit: usd("0.5")})
	if err != nil || got.Status != statusExhausted {
		t.Fatalf("lower limit below spend = %q, %v", got.Status, err)
	}
	got, err = f.s.updateShare(f.ctx, alice, sh.ID, shareUpdate{SetUSDLimit: true})
	if err != nil || got.Status != statusActive || got.Terms.USDLimit != nil {
		t.Fatalf("remove limit = %+v, %v", got, err)
	}
	ask, models := approvalAsk, []string{"model-a", "model-b"}
	got, err = f.s.updateShare(f.ctx, alice, sh.ID, shareUpdate{ApprovalMode: &ask, Models: models,
		SetMaxOutputTokens: true, MaxOutputTokens: intp(100)})
	if err != nil || got.ApprovalMode != approvalAsk || len(got.Terms.Models) != 2 || *got.Terms.MaxOutputTokens != 100 {
		t.Fatalf("mode/models = %+v, %v", got, err)
	}

	_, err = f.s.updateShare(f.ctx, alice, sh.ID, shareUpdate{Models: []string{"model-z"}})
	wantFields(t, err, "models")
	past := f.now.Add(-time.Minute)
	_, err = f.s.updateShare(f.ctx, alice, sh.ID, shareUpdate{EndsAt: &past})
	wantFields(t, err, "ends_at")
	_, err = f.s.updateShare(f.ctx, alice, sh.ID, shareUpdate{SetRequestLimit: true, RequestLimit: intp(0)})
	wantFields(t, err, "request_limit")

	for _, terminal := range []string{statusRevoked, statusExpired} {
		f.exec(`UPDATE shares SET status = $2 WHERE id = $1`, sh.ID, terminal)
		_, err = f.s.updateShare(f.ctx, alice, sh.ID, shareUpdate{SetRequestLimit: true, RequestLimit: intp(5)})
		wantErr(t, err, errConflict)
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
	p := f.provider(alice, visibilityFriends)
	q := f.provider(alice, visibilityFriends)

	toBob := f.share(alice, p.ID, toUser(bob), approvalAuto, f.terms())
	toCarol := f.share(alice, p.ID, toUser(carol), approvalAuto, f.terms())
	toGroupShare := f.share(alice, p.ID, toGroup(g), approvalAuto, f.terms())
	other := f.share(alice, q.ID, toUser(bob), approvalAuto, f.terms())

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
	for id, want := range map[string]string{toBob.ID: statusRevoked, other.ID: statusRevoked, toCarol.ID: statusActive, toGroupShare.ID: statusActive} {
		if got := f.shareStatus(id); got != want {
			t.Errorf("after RevokeDirectShares %s = %s, want %s", id, got, want)
		}
	}

	tx, _ = f.pool.Begin(f.ctx)
	if err := f.s.RevokeGroupShares(f.ctx, tx, g, alice, alice); err != nil {
		t.Fatal(err)
	}
	if err := tx.Commit(f.ctx); err != nil {
		t.Fatal(err)
	}
	if f.shareStatus(toGroupShare.ID) != statusRevoked {
		t.Fatal("group share not revoked")
	}
	if len(f.stoppedCalls()) != 0 {
		t.Fatal("revoker called OnSharesStopped; the proxy watchdog owns that")
	}

	pending, err := f.s.createShareRequest(f.ctx, carol, shareRequestCreate{ProviderID: p.ID, Terms: f.terms()})
	if err != nil {
		t.Fatal(err)
	}
	if err := f.s.deleteProvider(f.ctx, alice, p.ID); err != nil {
		t.Fatal(err)
	}
	var ct, nonce []byte
	var version int
	if err := f.pool.QueryRow(f.ctx, `SELECT credential_ciphertext, credential_nonce, credential_key_version
		FROM providers WHERE id = $1`, p.ID).Scan(&ct, &nonce, &version); err != nil {
		t.Fatal(err)
	}
	if _, err := f.s.sealer.open(p.ID, ct, nonce, version); err == nil || len(ct) != 1 {
		t.Fatalf("deleted provider keeps a usable credential (%d bytes)", len(ct))
	}
	calls := f.stoppedCalls()
	if len(calls) != 1 || fmt.Sprint(calls[0]) != fmt.Sprint([]string{toCarol.ID}) || f.stopReason(toCarol.ID) != ErrShareRevoked {
		t.Fatalf("OnSharesStopped calls after delete = %v, reason %v; want one call with %s, revoked",
			calls, f.stopReason(toCarol.ID), toCarol.ID)
	}
	if f.shareStatus(toCarol.ID) != statusRevoked {
		t.Fatal("share of a deleted provider still active")
	}
	got, err := f.s.listShareRequests(f.ctx, carol, "outgoing", "", 50, "")
	if err != nil || len(got) != 1 || got[0].ID != pending.ID || got[0].Status != requestDeclined {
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
	p := f.provider(alice, visibilityGroups, g)
	visible := func() bool {
		list, err := f.s.borrow(f.ctx, bob, "", 50, "")
		if err != nil {
			t.Fatal(err)
		}
		return slices.ContainsFunc(list, func(b borrowable) bool { return b.Provider.ID == p.ID })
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
	if err := f.s.RevokeGroupShares(f.ctx, tx, g, alice, alice); err != nil {
		t.Fatal(err)
	}
	if err := tx.Commit(f.ctx); err != nil {
		t.Fatal(err)
	}
	if visible() {
		t.Fatal("bob still sees the provider of a lender who left the group")
	}
	if got, err := f.s.getProvider(f.ctx, alice, p.ID); err != nil || len(got.VisibleGroupIDs) != 0 {
		t.Fatalf("provider after leaving = %+v, %v", got, err)
	}
}

func TestRemovedMemberIsToldOfLostShares(t *testing.T) {
	f := newFixture(t)
	alice, bob, carol, dave, erin := f.user("alice"), f.user("bob"), f.user("carol"), f.user("dave"), f.user("erin")
	f.exec(`UPDATE users SET display_name = initcap(handle)`)
	g := f.group("Night Shift", alice, bob, carol, dave)
	empty := f.group("Day Shift", alice, erin)
	p, q, r, d := f.provider(alice, visibilityFriends), f.provider(carol, visibilityFriends), f.provider(bob, visibilityFriends), f.provider(dave, visibilityFriends)
	f.exec(`UPDATE providers SET display_name = 'Mock OpenAI' WHERE id = $1`, p.ID)
	f.exec(`UPDATE providers SET display_name = 'Mock Claude' WHERE id = $1`, q.ID)
	f.exec(`UPDATE providers SET display_name = 'Bob GPT' WHERE id = $1`, r.ID)
	f.exec(`UPDATE providers SET display_name = 'Dave GPT' WHERE id = $1`, d.ID)
	fromAlice, fromCarol := f.share(alice, p.ID, toGroup(g), approvalAuto, f.terms()), f.share(carol, q.ID, toGroup(g), approvalAuto, f.terms())
	fromBob, revoked := f.share(bob, r.ID, toGroup(g), approvalAuto, f.terms()), f.share(alice, p.ID, toGroup(g), approvalAuto, f.terms())
	fromDave := f.share(dave, d.ID, toGroup(g), approvalAuto, f.terms())
	f.exec(`UPDATE shares SET status = 'revoked' WHERE id = $1`, revoked.ID)
	leave := func(groupID, member, actor string) {
		t.Helper()
		err := storage.WithTx(f.ctx, f.pool, func(tx pgx.Tx) error {
			if _, err := tx.Exec(f.ctx, `DELETE FROM group_members WHERE group_id = $1 AND user_id = $2`, groupID, member); err != nil {
				return err
			}
			return f.s.RevokeGroupShares(f.ctx, tx, groupID, member, actor)
		})
		if err != nil {
			t.Fatal(err)
		}
	}
	want := func(user, shareID, w string) {
		t.Helper()
		if got := f.notices(user, shareID, "share_changed"); got != w {
			t.Fatalf("notices = %q, want %q", got, w)
		}
	}

	leave(g, bob, alice)
	want(bob, fromAlice.ID, `Removed from group: You were removed from the group "Night Shift", so you can no longer use Alice's share of Mock OpenAI.`)
	want(bob, fromCarol.ID, `Removed from group: You were removed from the group "Night Shift", so you can no longer use Carol's share of Mock Claude.`)
	want(bob, fromBob.ID, `Removed from group: You were removed from the group "Night Shift", so your share of Bob GPT with it ended.`)
	want(bob, fromDave.ID, `Removed from group: You were removed from the group "Night Shift", so you can no longer use Dave's share of Dave GPT.`)
	want(bob, revoked.ID, "")
	if n := f.notifications(bob, "share_changed"); n != 4 {
		t.Fatalf("removed member got %d share notices, want 4", n)
	}
	want(alice, fromBob.ID, "")
	for _, u := range []string{carol, dave} {
		want(u, fromBob.ID, `Share revoked: Bob is no longer in the group, so your share of Bob GPT ended. The share is with the group "Night Shift".`)
	}
	for _, u := range []string{alice, carol, dave} {
		want(u, fromAlice.ID, "")
		want(u, fromCarol.ID, "")
	}

	leave(g, dave, dave)
	want(dave, fromAlice.ID, "")
	want(dave, fromCarol.ID, "")
	want(dave, fromDave.ID, "")
	for _, u := range []string{alice, carol} {
		want(u, fromDave.ID, `Share revoked: Dave is no longer in the group, so your share of Dave GPT ended. The share is with the group "Night Shift".`)
	}

	leave(empty, erin, alice)
	if n := f.notifications(erin, "share_changed"); n != 0 {
		t.Fatalf("removal from a group without shares sent %d notices", n)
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
		sh := share{Terms: shareTerms{USDLimit: &limit}, Spent: accounting.FromNanos(tt.spent), Reserved: accounting.FromNanos(tt.reserved)}
		if got, ok := sh.remaining(); !ok || got.Nanos() != tt.want {
			t.Errorf("Remaining(%d - %d - %d) = %d, %v; want %d", tt.limit, tt.spent, tt.reserved, got.Nanos(), ok, tt.want)
		}
	}
	if _, ok := (share{}).remaining(); ok {
		t.Error("uncapped share reports a remaining amount")
	}
}

// deleteProvider and updateProvider lock the provider, then its shares and requests. While another
// transaction holds the provider, every path must wait for it without already holding the row.
func TestProviderIsLockedBeforeItsSharesAndRequests(t *testing.T) {
	f := newFixture(t)
	alice, bob := f.user("alice"), f.user("bob")
	f.befriend(alice, bob)
	p := f.provider(alice, visibilityFriends)
	sh := f.share(alice, p.ID, toUser(bob), approvalAuto, f.terms())
	req, err := f.s.createShareRequest(f.ctx, bob, shareRequestCreate{ProviderID: p.ID, Terms: f.terms()})
	if err != nil {
		t.Fatal(err)
	}

	steps := []struct {
		name, table, row string
		run              func() error
	}{
		{"UpdateShare", "shares", sh.ID, func() error {
			_, err := f.s.updateShare(f.ctx, alice, sh.ID, shareUpdate{Models: []string{"model-b"}})
			return err
		}},
		{"CounterShareRequest", "share_requests", req.ID, func() error {
			_, err := f.s.counterShareRequest(f.ctx, alice, req.ID, f.terms("model-b"))
			return err
		}},
		{"AcceptShareRequest", "share_requests", req.ID, func() error {
			_, err := f.s.acceptShareRequest(f.ctx, bob, req.ID)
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

func TestShareUpdatedToAsk(t *testing.T) {
	f := newFixture(t)
	alice, bob, carol := f.user("alice"), f.user("bob"), f.user("carol")
	f.exec(`UPDATE users SET display_name = initcap(handle) WHERE id IN ($1, $2, $3)`, alice, bob, carol)
	f.befriend(alice, bob)
	g := f.group("Night Shift", alice, bob, carol)
	p := f.provider(alice, visibilityFriends)
	f.exec(`UPDATE providers SET display_name = 'Mock OpenAI' WHERE id = $1`, p.ID)
	update := func(id string, in shareUpdate) {
		t.Helper()
		if _, err := f.s.updateShare(f.ctx, alice, id, in); err != nil {
			t.Fatal(err)
		}
	}
	want := func(user, shareID string, w ...string) {
		t.Helper()
		if got, w := f.notices(user, shareID, "share_changed"), strings.Join(w, " | "); got != w {
			t.Fatalf("notices = %q, want %q", got, w)
		}
	}
	ask, auto := approvalAsk, approvalAuto
	const toAsk = "Share updated: Alice now approves each request for Mock OpenAI; ask for access with /borrow or on the Borrow page."
	const changed = "Share updated: Alice changed the terms of your share of Mock OpenAI."

	direct := f.share(alice, p.ID, toUser(bob), approvalAuto, f.terms())
	update(direct.ID, shareUpdate{ApprovalMode: &ask})
	update(direct.ID, shareUpdate{ApprovalMode: &ask, SetRequestLimit: true, RequestLimit: intp(5)})
	update(direct.ID, shareUpdate{ApprovalMode: &auto})
	update(direct.ID, shareUpdate{SetRequestLimit: true, RequestLimit: intp(6)})
	want(bob, direct.ID, toAsk, changed, changed, changed)

	group := f.share(alice, p.ID, toGroup(g), approvalAuto, f.terms())
	update(group.ID, shareUpdate{ApprovalMode: &ask})
	for _, u := range []string{bob, carol} {
		want(u, group.ID, toAsk+` The share is with the group "Night Shift".`)
	}
	want(alice, group.ID)
}

func TestTwinHeldThroughAnotherGroupNamesTheEnd(t *testing.T) {
	f := newFixture(t)
	alice, bob, carol := f.user("alice"), f.user("bob"), f.user("carol")
	f.exec(`UPDATE users SET display_name = initcap(handle) WHERE id IN ($1, $2, $3)`, alice, bob, carol)
	g1, g2 := f.group("Night Shift", alice, bob, carol), f.group("Day Shift", alice, bob)
	p := f.provider(alice, visibilityFriends)
	f.exec(`UPDATE providers SET display_name = 'Mock OpenAI' WHERE id = $1`, p.ID)
	notified := f.share(alice, p.ID, toGroup(g1), approvalAuto, f.terms())
	f.share(alice, p.ID, toGroup(g2), approvalAuto, f.terms())
	if _, err := f.s.changeShareState(f.ctx, alice, notified.ID, actionPause); err != nil {
		t.Fatal(err)
	}
	until := " until " + notified.Terms.EndsAt.UTC().Format("2006-01-02 15:04") + " UTC"
	for u, end := range map[string]string{bob: until, carol: ""} {
		want := "Share paused: Alice paused your share of Mock OpenAI" + end + `. The share is with the group "Night Shift".`
		if got := f.notices(u, notified.ID, "share_changed"); got != want {
			t.Fatalf("notices = %q, want %q", got, want)
		}
	}
}

func TestShareChangedBodies(t *testing.T) {
	f := newFixture(t)
	alice, bob, carol := f.user("alice"), f.user("bob"), f.user("carol")
	f.exec(`UPDATE users SET display_name = initcap(handle) WHERE id IN ($1, $2, $3)`, alice, bob, carol)
	f.befriend(alice, bob)
	g := f.group(`Team "A" \ B`, alice, bob, carol)
	p, q := f.provider(alice, visibilityFriends), f.provider(alice, visibilityFriends)
	f.exec(`UPDATE providers SET display_name = 'Mock OpenAI' WHERE id = $1`, p.ID)
	f.exec(`UPDATE providers SET display_name = 'Mock Claude' WHERE id = $1`, q.ID)

	must := func(_ share, err error) {
		t.Helper()
		if err != nil {
			t.Fatal(err)
		}
	}
	inTx := func(revoke func(tx pgx.Tx) error) {
		t.Helper()
		tx, err := f.pool.Begin(f.ctx)
		if err != nil {
			t.Fatal(err)
		}
		if err := revoke(tx); err != nil {
			t.Fatal(err)
		}
		if err := tx.Commit(f.ctx); err != nil {
			t.Fatal(err)
		}
	}
	notices := func(user, shareID string, want ...string) {
		t.Helper()
		if got, w := f.notices(user, shareID, "share_changed"), strings.Join(want, " | "); got != w {
			t.Fatalf("notices = %q, want %q", got, w)
		}
	}
	const inGroup = ` The share is with the group "Team "A" \ B".`

	direct := f.share(alice, p.ID, toUser(bob), approvalAuto, f.terms())
	must(f.s.changeShareState(f.ctx, alice, direct.ID, actionPause))
	must(f.s.changeShareState(f.ctx, alice, direct.ID, actionResume))
	must(f.s.updateShare(f.ctx, alice, direct.ID, shareUpdate{SetRequestLimit: true, RequestLimit: intp(5)}))
	must(f.s.changeShareState(f.ctx, alice, direct.ID, actionRevoke))
	notices(bob, direct.ID,
		"Share paused: Alice paused your share of Mock OpenAI.",
		"Share resumed: Alice resumed your share of Mock OpenAI.",
		"Share updated: Alice changed the terms of your share of Mock OpenAI.",
		"Share revoked: Alice revoked your share of Mock OpenAI.")

	direct = f.share(alice, p.ID, toUser(bob), approvalAuto, f.terms())
	group := f.share(alice, p.ID, toGroup(g), approvalAuto, f.terms())
	must(f.s.changeShareState(f.ctx, alice, group.ID, actionPause))
	if err := f.s.deleteProvider(f.ctx, alice, p.ID); err != nil {
		t.Fatal(err)
	}
	notices(bob, direct.ID, "Share revoked: Alice deleted Mock OpenAI, so your share of it ended.")
	until := " until " + group.Terms.EndsAt.UTC().Format("2006-01-02 15:04") + " UTC"
	for u, paused := range map[string]string{bob: until, carol: ""} {
		notices(u, group.ID,
			"Share paused: Alice paused your share of Mock OpenAI"+paused+"."+inGroup,
			"Share revoked: Alice deleted Mock OpenAI, so your share of it ended."+inGroup)
	}
	notices(alice, group.ID)

	r := f.provider(bob, visibilityFriends)
	f.exec(`UPDATE providers SET display_name = 'Bob GPT' WHERE id = $1`, r.ID)
	unfriend := func(actor, other string) (lent, borrowed share) {
		t.Helper()
		lent, borrowed = f.share(alice, q.ID, toUser(bob), approvalAuto, f.terms()), f.share(bob, r.ID, toUser(alice), approvalAuto, f.terms())
		inTx(func(tx pgx.Tx) error { return f.s.RevokeDirectShares(f.ctx, tx, actor, other) })
		for _, id := range []string{lent.ID, borrowed.ID} {
			if got := f.notices(actor, id, "share_changed"); got != "" {
				t.Fatalf("actor notified of their own unfriend: %q", got)
			}
		}
		return lent, borrowed
	}
	lent, borrowed := unfriend(bob, alice)
	notices(alice, lent.ID, "Share revoked: Bob ended your friendship, so your share of Mock Claude with them ended.")
	notices(alice, borrowed.ID, "Share revoked: You and Bob are no longer friends, so your share of Bob GPT ended.")
	lent, borrowed = unfriend(alice, bob)
	notices(bob, lent.ID, "Share revoked: You and Alice are no longer friends, so your share of Mock Claude ended.")
	notices(bob, borrowed.ID, "Share revoked: Alice ended your friendship, so your share of Bob GPT with them ended.")

	group = f.share(alice, q.ID, toGroup(g), approvalAuto, f.terms())
	inTx(func(tx pgx.Tx) error { return f.s.RevokeGroupShares(f.ctx, tx, g, alice, alice) })
	for _, u := range []string{bob, carol} {
		notices(u, group.ID, "Share revoked: Alice is no longer in the group, so your share of Mock Claude ended."+inGroup)
	}
}
