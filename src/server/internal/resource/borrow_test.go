package resource

import (
	"testing"
	"time"
)

func (f *fixture) borrow(user, group string) map[string]Borrowable {
	f.t.Helper()
	items, err := f.s.Borrow(f.ctx, user, group, 100, "")
	if err != nil {
		f.t.Fatalf("Borrow: %v", err)
	}
	out := make(map[string]Borrowable, len(items))
	for _, b := range items {
		out[b.Provider.ID] = b
	}
	return out
}

func TestBorrowVisibilityAndUsability(t *testing.T) {
	f := newFixture(t)
	alice, bob, carol, dave := f.user("alice"), f.user("bob"), f.user("carol"), f.user("dave")
	f.befriend(alice, bob)
	g := f.group("g", alice, carol)

	friendsOnly := f.provider(alice, VisibilityFriends)
	groupOnly := f.provider(alice, VisibilityGroups, g)
	private := f.provider(alice, VisibilityPrivate)
	deleted := f.provider(alice, VisibilityFriends)
	if err := f.s.DeleteProvider(f.ctx, alice, deleted.ID); err != nil {
		t.Fatal(err)
	}
	bobsOwn := f.provider(bob, VisibilityFriends)

	seen := f.borrow(bob, "")
	if len(seen) != 1 {
		t.Fatalf("bob sees %d providers, want only the friends-visible one", len(seen))
	}
	b := seen[friendsOnly.ID]
	if b.Usable || b.Share != nil || b.Via.Type != GranteeUser || b.Via.ID != alice || b.Owner.Handle != "alice" ||
		len(b.Models) != 2 {
		t.Fatalf("visible without a share = %+v", b)
	}
	if _, ok := f.borrow(alice, "")[bobsOwn.ID]; !ok {
		t.Fatal("alice does not see her friend's provider")
	}
	if own := f.borrow(alice, ""); len(own) != 1 {
		t.Fatalf("alice sees her own providers: %v", own)
	}
	if got := f.borrow(carol, ""); len(got) != 1 || got[groupOnly.ID].Via.ID != g || got[groupOnly.ID].Via.Type != GranteeGroup {
		t.Fatalf("carol via group = %+v", got)
	}
	if got := f.borrow(dave, ""); len(got) != 0 {
		t.Fatalf("stranger sees %v", got)
	}

	ask := f.share(alice, private.ID, toUser(bob), ApprovalAsk, f.terms())
	b = f.borrow(bob, "")[private.ID]
	if b.Usable || b.Share == nil || b.Share.ID != ask.ID {
		t.Fatalf("ask-mode offer = %+v; want visible, not usable", b)
	}

	capped := f.terms()
	capped.USDLimit = usd("5")
	auto := f.share(alice, private.ID, toUser(bob), ApprovalAuto, capped)
	f.exec(`UPDATE shares SET spent_nano = 1000000000, reserved_nano = 500000000 WHERE id = $1`, auto.ID)
	b = f.borrow(bob, "")[private.ID]
	if !b.Usable || b.Share.ID != auto.ID || b.Remaining == nil || b.Remaining.String() != "3.5" {
		t.Fatalf("auto share = %+v (remaining %v)", b, b.Remaining)
	}

	f.unfriend(alice, bob)
	b, ok := f.borrow(bob, "")[private.ID]
	if !ok || b.Usable {
		t.Fatalf("after unfriending, direct share still usable: %+v", b)
	}
	if _, ok := f.borrow(bob, "")[friendsOnly.ID]; ok {
		t.Fatal("friends-visible provider still visible after unfriending")
	}
	f.befriend(alice, bob)

	later := f.terms()
	start := f.now.Add(time.Hour)
	later.StartsAt = &start
	groupShare := f.share(alice, groupOnly.ID, toGroup(g), ApprovalAuto, later)
	if b := f.borrow(carol, g)[groupOnly.ID]; b.Usable || b.Share == nil || b.Share.ID != groupShare.ID {
		t.Fatalf("scheduled group share = %+v", b)
	}
	f.now = start
	if b := f.borrow(carol, g)[groupOnly.ID]; !b.Usable {
		t.Fatalf("group share in period = %+v", b)
	}
	if got := f.borrow(dave, g); len(got) != 0 {
		t.Fatalf("filter by a group dave is not in = %v", got)
	}
	if got := f.borrow(carol, "0190f1c2-0000-7000-8000-000000000009"); len(got) != 0 {
		t.Fatalf("filter by a group carol is not in = %v", got)
	}
	_, err := f.s.Borrow(f.ctx, carol, "nope", 10, "")
	wantFields(t, err, "group_id")

	req, err := f.s.CreateShareRequest(f.ctx, bob, ShareRequestCreate{ProviderID: friendsOnly.ID, Terms: f.terms()})
	if err != nil {
		t.Fatal(err)
	}
	if b := f.borrow(bob, "")[friendsOnly.ID]; b.PendingRequestID != req.ID {
		t.Fatalf("pending_request_id = %q, want %q", b.PendingRequestID, req.ID)
	}

	page, err := f.s.Borrow(f.ctx, bob, "", 1, "")
	if err != nil || len(page) != 2 {
		t.Fatalf("page of 1 = %d rows, %v; want 2 (one extra)", len(page), err)
	}
	next, err := f.s.Borrow(f.ctx, bob, "", 1, page[0].Provider.ID)
	if err != nil || len(next) != 1 || next[0].Provider.ID != page[1].Provider.ID {
		t.Fatalf("next page = %v, %v", next, err)
	}
}

func TestShareRequestFlows(t *testing.T) {
	f := newFixture(t)
	alice, bob, carol, eve := f.user("alice"), f.user("bob"), f.user("carol"), f.user("eve")
	f.befriend(alice, bob)
	g := f.group("g", alice, carol)
	p := f.provider(alice, VisibilityFriends)
	gp := f.provider(alice, VisibilityGroups, g)
	hidden := f.provider(alice, VisibilityPrivate)

	ask := func(user, providerID, group string) (ShareRequest, error) {
		return f.s.CreateShareRequest(f.ctx, user, ShareRequestCreate{ProviderID: providerID, GroupID: group,
			Terms: f.terms(), Message: "please"})
	}

	t.Run("not visible", func(t *testing.T) {
		_, err := ask(bob, hidden.ID, "")
		wantErr(t, err, ErrNotFound)
		_, err = ask(eve, p.ID, "")
		wantErr(t, err, ErrNotFound)
	})

	t.Run("accept as proposed", func(t *testing.T) {
		r, err := ask(bob, p.ID, "")
		if err != nil || r.Status != RequestPending || r.Message != "please" || f.notifications(alice, "share_request") != 1 {
			t.Fatalf("create = %+v, %v", r, err)
		}
		_, err = ask(bob, p.ID, "")
		wantErr(t, err, ErrConflict)
		_, err = f.s.AcceptShareRequest(f.ctx, bob, r.ID)
		wantErr(t, err, ErrConflict)
		_, err = f.s.AcceptShareRequest(f.ctx, eve, r.ID)
		wantErr(t, err, ErrNotFound)

		r, err = f.s.AcceptShareRequest(f.ctx, alice, r.ID)
		if err != nil || r.Status != RequestAccepted || r.ShareID == "" {
			t.Fatalf("accept = %+v, %v", r, err)
		}
		sh, err := f.s.GetShare(f.ctx, bob, r.ShareID)
		if err != nil || sh.ApprovalMode != ApprovalAuto || sh.Grantee.ID != bob || sh.Status != StatusActive {
			t.Fatalf("created share = %+v, %v", sh, err)
		}
		if f.notifications(bob, "share_request_decided") != 1 || f.notifications(bob, "share_created") != 1 {
			t.Fatal("bob not notified of acceptance")
		}
		_, err = f.s.DeclineShareRequest(f.ctx, alice, r.ID)
		wantErr(t, err, ErrConflict)
	})

	t.Run("counter then requester accepts", func(t *testing.T) {
		r, err := ask(bob, p.ID, "")
		if err != nil {
			t.Fatal(err)
		}
		counter := f.terms("model-b")
		counter.USDLimit = usd("2.5")
		_, err = f.s.CounterShareRequest(f.ctx, bob, r.ID, counter)
		wantErr(t, err, ErrConflict)
		_, err = f.s.CounterShareRequest(f.ctx, alice, r.ID, f.terms("model-z"))
		wantFields(t, err, "models")
		r, err = f.s.CounterShareRequest(f.ctx, alice, r.ID, counter)
		if err != nil || r.Status != RequestCountered || r.CounterTerms == nil || r.CounterTerms.USDLimit.String() != "2.5" {
			t.Fatalf("counter = %+v, %v", r, err)
		}
		_, err = f.s.AcceptShareRequest(f.ctx, alice, r.ID)
		wantErr(t, err, ErrConflict)
		r, err = f.s.AcceptShareRequest(f.ctx, bob, r.ID)
		if err != nil || r.Status != RequestAccepted {
			t.Fatalf("requester accepts counter = %+v, %v", r, err)
		}
		sh, _ := f.s.GetShare(f.ctx, bob, r.ShareID)
		if sh.Terms.USDLimit == nil || sh.Terms.USDLimit.String() != "2.5" || sh.Terms.Models[0] != "model-b" {
			t.Fatalf("share from counter terms = %+v", sh.Terms)
		}
	})

	t.Run("decline", func(t *testing.T) {
		r, _ := ask(bob, p.ID, "")
		_, err := f.s.DeclineShareRequest(f.ctx, bob, r.ID)
		wantErr(t, err, ErrConflict)
		_, err = f.s.DeclineShareRequest(f.ctx, eve, r.ID)
		wantErr(t, err, ErrNotFound)
		bobNotes := f.notifications(bob, "share_request_decided")
		r, err = f.s.DeclineShareRequest(f.ctx, alice, r.ID)
		if err != nil || r.Status != RequestDeclined || f.notifications(bob, "share_request_decided") != bobNotes+1 {
			t.Fatalf("owner declines pending = %q, %v", r.Status, err)
		}
		_, err = f.s.DeclineShareRequest(f.ctx, alice, r.ID)
		wantErr(t, err, ErrConflict)

		r, _ = ask(bob, p.ID, "")
		if _, err := f.s.CounterShareRequest(f.ctx, alice, r.ID, f.terms("model-b")); err != nil {
			t.Fatal(err)
		}
		_, err = f.s.DeclineShareRequest(f.ctx, alice, r.ID)
		wantErr(t, err, ErrConflict)
		aliceNotes := f.notifications(alice, "share_request_decided")
		r, err = f.s.DeclineShareRequest(f.ctx, bob, r.ID)
		if err != nil || r.Status != RequestDeclined || f.notifications(alice, "share_request_decided") != aliceNotes+1 {
			t.Fatalf("requester declines counter = %q, %v", r.Status, err)
		}
	})

	t.Run("group request", func(t *testing.T) {
		_, err := ask(carol, gp.ID, "")
		wantFields(t, err, "group_id")
		_, err = ask(carol, gp.ID, "0190f1c2-0000-7000-8000-000000000009")
		wantErr(t, err, ErrNotFound)
		r, err := ask(carol, gp.ID, g)
		if err != nil || r.GroupID != g {
			t.Fatalf("group request = %+v, %v", r, err)
		}
		r, err = f.s.AcceptShareRequest(f.ctx, alice, r.ID)
		if err != nil {
			t.Fatal(err)
		}
		if sh, err := f.s.GetShare(f.ctx, carol, r.ShareID); err != nil || sh.Grantee.Type != GranteeGroup || sh.Grantee.ID != g {
			t.Fatalf("group share = %+v, %v", sh, err)
		}
	})

	t.Run("expired terms cannot be accepted", func(t *testing.T) {
		r, err := ask(bob, p.ID, "")
		if err != nil {
			t.Fatal(err)
		}
		saved := f.now
		f.now = f.now.Add(48 * time.Hour)
		_, err = f.s.AcceptShareRequest(f.ctx, alice, r.ID)
		f.now = saved
		wantErr(t, err, ErrConflict)
		if _, err := f.s.DeclineShareRequest(f.ctx, alice, r.ID); err != nil {
			t.Fatal(err)
		}
	})

	t.Run("lists", func(t *testing.T) {
		in, err := f.s.ListShareRequests(f.ctx, alice, "", RequestAccepted, 50, "")
		if err != nil || len(in) != 3 {
			t.Fatalf("alice incoming accepted = %d, %v", len(in), err)
		}
		out, err := f.s.ListShareRequests(f.ctx, bob, "outgoing", "", 50, "")
		if err != nil || len(out) != 5 {
			t.Fatalf("bob outgoing = %d, %v", len(out), err)
		}
		if none, _ := f.s.ListShareRequests(f.ctx, bob, "incoming", "", 50, ""); len(none) != 0 {
			t.Fatalf("bob incoming = %v", none)
		}
		_, err = f.s.ListShareRequests(f.ctx, bob, "sideways", "", 50, "")
		wantFields(t, err, "direction")
	})
}
