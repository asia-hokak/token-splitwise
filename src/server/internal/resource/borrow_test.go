package resource

import (
	"fmt"
	"slices"
	"strings"
	"testing"
	"time"
)

func (f *fixture) borrow(user, group string) map[string]borrowable {
	f.t.Helper()
	items, err := f.s.borrow(f.ctx, user, group, 100, "")
	if err != nil {
		f.t.Fatalf("Borrow: %v", err)
	}
	out := make(map[string]borrowable, len(items))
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

	friendsOnly := f.provider(alice, visibilityFriends)
	groupOnly := f.provider(alice, visibilityGroups, g)
	private := f.provider(alice, visibilityPrivate)
	deleted := f.provider(alice, visibilityFriends)
	if err := f.s.deleteProvider(f.ctx, alice, deleted.ID); err != nil {
		t.Fatal(err)
	}
	bobsOwn := f.provider(bob, visibilityFriends)

	seen := f.borrow(bob, "")
	if len(seen) != 1 {
		t.Fatalf("bob sees %d providers, want only the friends-visible one", len(seen))
	}
	b := seen[friendsOnly.ID]
	if b.Usable || b.Share != nil || b.Via.Type != granteeTypeUser || b.Via.ID != alice || b.Owner.Handle != "alice" ||
		len(b.Models) != 2 {
		t.Fatalf("visible without a share = %+v", b)
	}
	if _, ok := f.borrow(alice, "")[bobsOwn.ID]; !ok {
		t.Fatal("alice does not see her friend's provider")
	}
	if own := f.borrow(alice, ""); len(own) != 1 {
		t.Fatalf("alice sees her own providers: %v", own)
	}
	if got := f.borrow(carol, ""); len(got) != 1 || got[groupOnly.ID].Via.ID != g || got[groupOnly.ID].Via.Type != granteeTypeGroup {
		t.Fatalf("carol via group = %+v", got)
	}
	if got := f.borrow(dave, ""); len(got) != 0 {
		t.Fatalf("stranger sees %v", got)
	}

	ask := f.share(alice, private.ID, toUser(bob), approvalAsk, f.terms())
	b = f.borrow(bob, "")[private.ID]
	if b.Usable || b.Share == nil || b.Share.ID != ask.ID {
		t.Fatalf("ask-mode offer = %+v; want visible, not usable", b)
	}

	capped := f.terms()
	capped.USDLimit = usd("5")
	auto := f.share(alice, private.ID, toUser(bob), approvalAuto, capped)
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
	groupShare := f.share(alice, groupOnly.ID, toGroup(g), approvalAuto, later)
	if b := f.borrow(carol, g)[groupOnly.ID]; b.Usable || b.Share == nil || b.Share.ID != groupShare.ID {
		t.Fatalf("scheduled group share = %+v", b)
	}
	f.now = start
	if b := f.borrow(carol, g)[groupOnly.ID]; !b.Usable {
		t.Fatalf("group share in period = %+v", b)
	}
	_, err := f.s.borrow(f.ctx, dave, g, 10, "")
	wantErr(t, err, ErrNotFound)
	_, err = f.s.borrow(f.ctx, carol, "0190f1c2-0000-7000-8000-000000000009", 10, "")
	wantErr(t, err, ErrNotFound)
	_, err = f.s.borrow(f.ctx, carol, "nope", 10, "")
	wantFields(t, err, "group_id")

	req, err := f.s.createShareRequest(f.ctx, bob, shareRequestCreate{ProviderID: friendsOnly.ID, Terms: f.terms()})
	if err != nil {
		t.Fatal(err)
	}
	if b := f.borrow(bob, "")[friendsOnly.ID]; b.PendingRequestID != req.ID {
		t.Fatalf("pending_request_id = %q, want %q", b.PendingRequestID, req.ID)
	}

	page, err := f.s.borrow(f.ctx, bob, "", 1, "")
	if err != nil || len(page) != 2 {
		t.Fatalf("page of 1 = %d rows, %v; want 2 (one extra)", len(page), err)
	}
	next, err := f.s.borrow(f.ctx, bob, "", 1, borrowableOf(page[0]).cursor())
	if err != nil || len(next) != 1 || next[0].Provider.ID != page[1].Provider.ID {
		t.Fatalf("next page = %v, %v", next, err)
	}
}

func TestBorrowVia(t *testing.T) {
	f := newFixture(t)
	alice, bob := f.user("alice"), f.user("bob")
	f.befriend(alice, bob)
	g := f.group("g", alice, bob)
	friendsP := f.provider(alice, visibilityFriends)
	groupsP := f.provider(alice, visibilityGroups, g)
	direct := f.provider(alice, visibilityPrivate)
	viaGroup := f.provider(alice, visibilityPrivate)
	f.share(alice, direct.ID, toUser(bob), approvalAsk, f.terms())
	f.share(alice, viaGroup.ID, toGroup(g), approvalAsk, f.terms())

	byOwner := granteeRef{Type: granteeTypeUser, ID: alice, DisplayName: "alice"}
	byGroup := granteeRef{Type: granteeTypeGroup, ID: g, DisplayName: "g"}
	check := func(name, group, providerID string, want granteeRef) {
		t.Helper()
		if got := f.borrow(bob, group)[providerID].Via; got != want {
			t.Errorf("%s: via = %+v, want %+v", name, got, want)
		}
	}
	check("groups provider of a friend", "", groupsP.ID, byGroup)
	check("friends provider without a share", "", friendsP.ID, byOwner)
	check("direct share", "", direct.ID, byOwner)
	check("group share", "", viaGroup.ID, byGroup)

	f.share(alice, groupsP.ID, toUser(bob), approvalAsk, f.terms())
	check("groups provider with a direct share", "", groupsP.ID, byOwner)
	check("group_id with a direct share", g, groupsP.ID, byGroup)
	check("group_id on a group share", g, viaGroup.ID, byGroup)
}

func TestShareRequestFlows(t *testing.T) {
	f := newFixture(t)
	alice, bob, carol, eve := f.user("alice"), f.user("bob"), f.user("carol"), f.user("eve")
	f.befriend(alice, bob)
	g := f.group("g", alice, carol)
	p := f.provider(alice, visibilityFriends)
	gp := f.provider(alice, visibilityGroups, g)
	hidden := f.provider(alice, visibilityPrivate)

	ask := func(user, providerID, group string) (shareRequest, error) {
		return f.s.createShareRequest(f.ctx, user, shareRequestCreate{ProviderID: providerID, GroupID: group,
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
		if err != nil || r.Status != requestPending || r.Message != "please" || f.notifications(alice, "share_request") != 1 {
			t.Fatalf("create = %+v, %v", r, err)
		}
		_, err = ask(bob, p.ID, "")
		wantErr(t, err, errConflict)
		_, err = f.s.acceptShareRequest(f.ctx, bob, r.ID)
		wantErr(t, err, errConflict)
		_, err = f.s.acceptShareRequest(f.ctx, eve, r.ID)
		wantErr(t, err, ErrNotFound)

		r, err = f.s.acceptShareRequest(f.ctx, alice, r.ID)
		if err != nil || r.Status != requestAccepted || r.ShareID == "" {
			t.Fatalf("accept = %+v, %v", r, err)
		}
		sh, err := f.s.getShare(f.ctx, bob, r.ShareID)
		if err != nil || sh.ApprovalMode != approvalAuto || sh.Grantee.ID != bob || sh.Status != statusActive {
			t.Fatalf("created share = %+v, %v", sh, err)
		}
		if f.notifications(bob, "share_request_decided") != 1 || f.notifications(bob, "share_created") != 1 {
			t.Fatal("bob not notified of acceptance")
		}
		_, err = f.s.declineShareRequest(f.ctx, alice, r.ID)
		wantErr(t, err, errConflict)
	})

	t.Run("counter then requester accepts", func(t *testing.T) {
		r, err := ask(bob, p.ID, "")
		if err != nil {
			t.Fatal(err)
		}
		counter := f.terms("model-b")
		counter.USDLimit = usd("2.5")
		_, err = f.s.counterShareRequest(f.ctx, bob, r.ID, counter)
		wantErr(t, err, errConflict)
		_, err = f.s.counterShareRequest(f.ctx, alice, r.ID, f.terms("model-z"))
		wantFields(t, err, "models")
		r, err = f.s.counterShareRequest(f.ctx, alice, r.ID, counter)
		if err != nil || r.Status != requestCountered || r.CounterTerms == nil || r.CounterTerms.USDLimit.String() != "2.5" {
			t.Fatalf("counter = %+v, %v", r, err)
		}
		_, err = f.s.acceptShareRequest(f.ctx, alice, r.ID)
		wantErr(t, err, errConflict)
		r, err = f.s.acceptShareRequest(f.ctx, bob, r.ID)
		if err != nil || r.Status != requestAccepted {
			t.Fatalf("requester accepts counter = %+v, %v", r, err)
		}
		sh, _ := f.s.getShare(f.ctx, bob, r.ShareID)
		if sh.Terms.USDLimit == nil || sh.Terms.USDLimit.String() != "2.5" || sh.Terms.Models[0] != "model-b" {
			t.Fatalf("share from counter terms = %+v", sh.Terms)
		}
	})

	t.Run("decline", func(t *testing.T) {
		r, _ := ask(bob, p.ID, "")
		_, err := f.s.declineShareRequest(f.ctx, bob, r.ID)
		wantErr(t, err, errConflict)
		_, err = f.s.declineShareRequest(f.ctx, eve, r.ID)
		wantErr(t, err, ErrNotFound)
		bobNotes := f.notifications(bob, "share_request_decided")
		r, err = f.s.declineShareRequest(f.ctx, alice, r.ID)
		if err != nil || r.Status != requestDeclined || f.notifications(bob, "share_request_decided") != bobNotes+1 {
			t.Fatalf("owner declines pending = %q, %v", r.Status, err)
		}
		_, err = f.s.declineShareRequest(f.ctx, alice, r.ID)
		wantErr(t, err, errConflict)

		r, _ = ask(bob, p.ID, "")
		if _, err := f.s.counterShareRequest(f.ctx, alice, r.ID, f.terms("model-b")); err != nil {
			t.Fatal(err)
		}
		_, err = f.s.declineShareRequest(f.ctx, alice, r.ID)
		wantErr(t, err, errConflict)
		aliceNotes := f.notifications(alice, "share_request_decided")
		r, err = f.s.declineShareRequest(f.ctx, bob, r.ID)
		if err != nil || r.Status != requestDeclined || f.notifications(alice, "share_request_decided") != aliceNotes+1 {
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
		r, err = f.s.acceptShareRequest(f.ctx, alice, r.ID)
		if err != nil {
			t.Fatal(err)
		}
		if sh, err := f.s.getShare(f.ctx, carol, r.ShareID); err != nil || sh.Grantee.Type != granteeTypeGroup || sh.Grantee.ID != g {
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
		_, err = f.s.acceptShareRequest(f.ctx, alice, r.ID)
		f.now = saved
		wantErr(t, err, errConflict)
		if _, err := f.s.declineShareRequest(f.ctx, alice, r.ID); err != nil {
			t.Fatal(err)
		}
	})

	t.Run("lists", func(t *testing.T) {
		in, err := f.s.listShareRequests(f.ctx, alice, "", requestAccepted, 50, "")
		if err != nil || len(in) != 3 {
			t.Fatalf("alice incoming accepted = %d, %v", len(in), err)
		}
		out, err := f.s.listShareRequests(f.ctx, bob, "outgoing", "", 50, "")
		if err != nil || len(out) != 5 {
			t.Fatalf("bob outgoing = %d, %v", len(out), err)
		}
		if none, _ := f.s.listShareRequests(f.ctx, bob, "incoming", "", 50, ""); len(none) != 0 {
			t.Fatalf("bob incoming = %v", none)
		}
		_, err = f.s.listShareRequests(f.ctx, bob, "sideways", "", 50, "")
		wantFields(t, err, "direction")
	})
}

func describe(items []borrowable) []string {
	var out []string
	for _, b := range items {
		s := b.Provider.ID + " usable=" + fmt.Sprint(b.Usable) + " via=" + b.Via.Type
		if b.Share != nil {
			s += " share=" + b.Share.ID
		}
		if b.Remaining != nil {
			s += " remaining=" + b.Remaining.String()
		}
		out = append(out, s)
	}
	return out
}

func TestBorrowListsEachUsableShare(t *testing.T) {
	f := newFixture(t)
	alice, bob := f.user("alice"), f.user("bob")
	f.befriend(alice, bob)
	g := f.group("g", alice, bob)
	twins := f.provider(alice, visibilityPrivate)
	single := f.provider(alice, visibilityPrivate)
	noShare := f.provider(alice, visibilityFriends)
	askOnly := f.provider(alice, visibilityPrivate)

	capped := f.terms()
	capped.USDLimit = usd("5")
	older := f.share(alice, twins.ID, toUser(bob), approvalAuto, capped)
	f.exec(`UPDATE shares SET spent_nano = 1000000000, reserved_nano = 500000000 WHERE id = $1`, older.ID)
	middle := f.share(alice, single.ID, toUser(bob), approvalAuto, f.terms())
	viaGroup := f.share(alice, twins.ID, toGroup(g), approvalAuto, f.terms())
	newer := f.share(alice, twins.ID, toUser(bob), approvalAuto, f.terms())
	ask := f.share(alice, askOnly.ID, toUser(bob), approvalAsk, f.terms())
	laterAsk := f.share(alice, twins.ID, toUser(bob), approvalAsk, f.terms())

	want := []string{
		twins.ID + " usable=true via=user share=" + newer.ID,
		twins.ID + " usable=true via=group share=" + viaGroup.ID,
		single.ID + " usable=true via=user share=" + middle.ID,
		twins.ID + " usable=true via=user share=" + older.ID + " remaining=3.5",
		askOnly.ID + " usable=false via=user share=" + ask.ID,
		noShare.ID + " usable=false via=user",
	}
	all, err := f.s.borrow(f.ctx, bob, "", 100, "")
	if err != nil {
		t.Fatal(err)
	}
	if got := describe(all); !slices.Equal(got, want) {
		t.Fatalf("borrow =\n%s\nwant\n%s", strings.Join(got, "\n"), strings.Join(want, "\n"))
	}

	for _, limit := range []int{1, 2, 4} {
		var paged []borrowable
		cursor := ""
		for {
			page, err := f.s.borrow(f.ctx, bob, "", limit, cursor)
			if err != nil {
				t.Fatal(err)
			}
			if len(page) <= limit {
				paged = append(paged, page...)
				break
			}
			paged = append(paged, page[:limit]...)
			cursor = borrowableOf(page[limit-1]).cursor()
		}
		if got := describe(paged); !slices.Equal(got, want) {
			t.Fatalf("pages of %d =\n%s\nwant\n%s", limit, strings.Join(got, "\n"), strings.Join(want, "\n"))
		}
	}

	inGroup, err := f.s.borrow(f.ctx, bob, g, 100, "")
	if err != nil {
		t.Fatal(err)
	}
	if got, want := describe(inGroup), []string{twins.ID + " usable=true via=group share=" + viaGroup.ID}; !slices.Equal(got, want) {
		t.Fatalf("borrow in group = %v, want %v", got, want)
	}

	carol, dave := f.user("carol"), f.user("dave")
	f.befriend(carol, dave)
	theirs := f.share(carol, f.provider(carol, visibilityPrivate).ID, toUser(dave), approvalAuto, f.terms())
	hidden := f.provider(carol, visibilityPrivate)
	for name, cursor := range map[string]string{"another user's share": theirs.ID, "a provider bob cannot see": hidden.ID,
		"an unknown id": "01ffffff-ffff-7fff-bfff-ffffffffffff"} {
		page, err := f.s.borrow(f.ctx, bob, "", 100, cursor)
		if err != nil {
			t.Fatal(err)
		}
		if got := describe(page); !slices.Equal(got, want) {
			t.Fatalf("cursor of %s, newer than every item =\n%s\nwant every item, as for an unknown id\n%s", name,
				strings.Join(got, "\n"), strings.Join(want, "\n"))
		}
	}

	f.now = f.now.Add(25 * time.Hour)
	ended, err := f.s.borrow(f.ctx, bob, "", 100, "")
	if err != nil {
		t.Fatal(err)
	}
	want = []string{
		askOnly.ID + " usable=false via=user share=" + ask.ID,
		noShare.ID + " usable=false via=user",
		single.ID + " usable=false via=user share=" + middle.ID,
		twins.ID + " usable=false via=user share=" + laterAsk.ID,
	}
	if got := describe(ended); !slices.Equal(got, want) {
		t.Fatalf("after every share's end =\n%s\nwant\n%s", strings.Join(got, "\n"), strings.Join(want, "\n"))
	}
}

func TestBorrowCursorAfterLeavingItsGroup(t *testing.T) {
	f := newFixture(t)
	alice, bob := f.user("alice"), f.user("bob")
	f.befriend(alice, bob)
	g := f.group("g", alice, bob)
	direct := f.provider(alice, visibilityPrivate)
	grouped := f.provider(alice, visibilityPrivate)
	directShare := f.share(alice, direct.ID, toUser(bob), approvalAuto, f.terms())
	groupShare := f.share(alice, grouped.ID, toGroup(g), approvalAuto, f.terms())
	later := f.provider(alice, visibilityFriends)

	first, err := f.s.borrow(f.ctx, bob, "", 1, "")
	if err != nil || len(first) != 2 || first[0].Share == nil || first[0].Share.ID != groupShare.ID {
		t.Fatalf("first page = %v, %v; want the group share's item first", describe(first), err)
	}
	f.exec(`DELETE FROM group_members WHERE group_id = $1 AND user_id = $2`, g, bob)

	want := []string{
		direct.ID + " usable=true via=user share=" + directShare.ID,
		later.ID + " usable=false via=user",
	}
	fresh, err := f.s.borrow(f.ctx, bob, "", 100, "")
	if err != nil || !slices.Equal(describe(fresh), want) {
		t.Fatalf("fresh first page = %v, %v; want %v", describe(fresh), err, want)
	}
	next, err := f.s.borrow(f.ctx, bob, "", 100, borrowableOf(first[0]).cursor())
	if err != nil || !slices.Equal(describe(next), want) {
		t.Fatalf("page after the group share's cursor = %v, %v; want %v", describe(next), err, want)
	}
}

func TestBorrowCursorOfAProviderThatTurnsInvisible(t *testing.T) {
	f := newFixture(t)
	alice, bob := f.user("alice"), f.user("bob")
	f.befriend(alice, bob)
	shared := f.provider(alice, visibilityPrivate)
	f.share(alice, shared.ID, toUser(bob), approvalAuto, f.terms())
	f.provider(alice, visibilityFriends)
	f.provider(alice, visibilityFriends)
	hidden := f.provider(alice, visibilityFriends)

	first, err := f.s.borrow(f.ctx, bob, "", 2, "")
	if err != nil || len(first) != 3 || first[1].Provider.ID != hidden.ID {
		t.Fatalf("first page = %v, %v; want the newest provider without a share second", describe(first), err)
	}
	f.exec(`UPDATE providers SET visibility = 'private' WHERE id = $1`, hidden.ID)

	fresh, err := f.s.borrow(f.ctx, bob, "", 100, "")
	if err != nil || len(fresh) != 3 {
		t.Fatalf("fresh first page = %v, %v; want 3 items", describe(fresh), err)
	}
	next, err := f.s.borrow(f.ctx, bob, "", 100, borrowableOf(first[1]).cursor())
	if err != nil {
		t.Fatal(err)
	}
	seen := append(describe(first[:2]), describe(next)...)
	for _, item := range describe(fresh) {
		if !slices.Contains(seen, item) {
			t.Fatalf("item %s skipped: first page %v, next page %v", item, describe(first[:2]), describe(next))
		}
	}
}
