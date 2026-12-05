package resource

import (
	"errors"
	"reflect"
	"slices"
	"testing"
	"time"
)

func TestShareRequestDecidedBodies(t *testing.T) {
	f := newFixture(t)
	alice, bob := f.user("alice"), f.user("bob")
	f.exec(`UPDATE users SET display_name = initcap(handle) WHERE id IN ($1, $2)`, alice, bob)
	f.befriend(alice, bob)
	g := f.group(`Team "A" \ B`, alice, bob)
	p := f.provider(alice, visibilityGroups, g)
	f.exec(`UPDATE providers SET display_name = 'Mock OpenAI' WHERE id = $1`, p.ID)

	must := func(_ shareRequest, err error) {
		t.Helper()
		if err != nil {
			t.Fatal(err)
		}
	}
	ask := func(group string) string {
		t.Helper()
		r, err := f.s.createShareRequest(f.ctx, bob, shareRequestCreate{ProviderID: p.ID, GroupID: group, Terms: f.terms()})
		must(r, err)
		return r.ID
	}
	bodyOf := func(kind, user, id, want string) {
		t.Helper()
		var got string
		if err := f.pool.QueryRow(f.ctx, `SELECT COALESCE(string_agg(body, ' | '), '') FROM notifications
			WHERE user_id = $1 AND subject_id = $2 AND kind = $3`, user, id, kind).Scan(&got); err != nil {
			t.Fatal(err)
		}
		if got != want {
			t.Fatalf("%s body = %q, want %q", kind, got, want)
		}
	}
	body := func(user, id, want string) { t.Helper(); bodyOf("share_request_decided", user, id, want) }

	id := ask("")
	bodyOf("share_request", alice, id, "Bob asked to use Mock OpenAI.")
	must(f.s.acceptShareRequest(f.ctx, alice, id))
	body(bob, id, "Alice accepted your request for Mock OpenAI.")

	id = ask("")
	must(f.s.declineShareRequest(f.ctx, alice, id))
	body(bob, id, "Alice declined your request for Mock OpenAI.")

	id = ask("")
	must(f.s.counterShareRequest(f.ctx, alice, id, f.terms()))
	body(bob, id, "Alice proposed different terms for your request for Mock OpenAI.")
	must(f.s.acceptShareRequest(f.ctx, bob, id))
	body(alice, id, "Bob accepted your counter-proposal for Mock OpenAI.")

	id = ask("")
	must(f.s.counterShareRequest(f.ctx, alice, id, f.terms()))
	must(f.s.declineShareRequest(f.ctx, bob, id))
	body(alice, id, "Bob declined your counter-proposal for Mock OpenAI.")

	id = ask(g)
	bodyOf("share_request", alice, id, `Bob asked to use Mock OpenAI for the group "Team "A" \ B". `+
		"Accepting shares it with every member of that group.")
	must(f.s.acceptShareRequest(f.ctx, alice, id))
	body(bob, id, `Alice accepted your request for Mock OpenAI. The request is for the group "Team "A" \ B".`)
}

func TestShareRequestDeclinedByProviderDelete(t *testing.T) {
	f := newFixture(t)
	alice, bob, carol := f.user("alice"), f.user("bob"), f.user("carol")
	f.exec(`UPDATE users SET display_name = initcap(handle) WHERE id IN ($1, $2, $3)`, alice, bob, carol)
	f.befriend(alice, bob)
	f.befriend(alice, carol)
	g := f.group("Night Shift", alice, bob, carol)
	p := f.provider(alice, visibilityGroups, g)
	f.exec(`UPDATE providers SET display_name = 'Mock OpenAI' WHERE id = $1`, p.ID)

	ask := func(user, group string) string {
		t.Helper()
		r, err := f.s.createShareRequest(f.ctx, user, shareRequestCreate{ProviderID: p.ID, GroupID: group, Terms: f.terms()})
		if err != nil {
			t.Fatal(err)
		}
		return r.ID
	}
	pending, countered, forGroup := ask(bob, ""), ask(carol, ""), ask(bob, g)
	if _, err := f.s.counterShareRequest(f.ctx, alice, countered, f.terms()); err != nil {
		t.Fatal(err)
	}
	if err := f.s.deleteProvider(f.ctx, alice, p.ID); err != nil {
		t.Fatal(err)
	}

	notice := func(user, id, want string) {
		t.Helper()
		var got string
		if err := f.pool.QueryRow(f.ctx, `SELECT COALESCE(string_agg(title || ': ' || body, ' | ' ORDER BY created_at, id), '')
			FROM notifications WHERE user_id = $1 AND subject_id = $2 AND kind = 'share_request_decided'`, user, id).Scan(&got); err != nil {
			t.Fatal(err)
		}
		if got != want {
			t.Fatalf("notices = %q, want %q", got, want)
		}
	}
	const declined = "Share request declined: Alice deleted Mock OpenAI, so your request for it was declined."
	notice(bob, pending, declined)
	notice(carol, countered, "Share request countered: Alice proposed different terms for your request for Mock OpenAI. | "+declined)
	notice(bob, forGroup, declined+` The request is for the group "Night Shift".`)
}

func TestShareRequestForGroupNeedsVisibilityThroughIt(t *testing.T) {
	f := newFixture(t)
	alice, bob := f.user("alice"), f.user("bob")
	f.befriend(alice, bob)
	g, h := f.group("g", alice, bob), f.group("h", alice, bob)
	friendsP := f.provider(alice, visibilityFriends)
	groupsP := f.provider(alice, visibilityGroups, g)
	shared := f.provider(alice, visibilityPrivate)
	f.share(alice, shared.ID, toGroup(g), approvalAsk, f.terms())

	ask := func(providerID, group string) error {
		_, err := f.s.createShareRequest(f.ctx, bob, shareRequestCreate{ProviderID: providerID, GroupID: group, Terms: f.terms()})
		return err
	}
	for _, c := range []struct {
		name, providerID, group string
		want                    error
	}{
		{"friends provider for a group", friendsP.ID, g, ErrNotFound},
		{"groups provider for its group", groupsP.ID, g, nil},
		{"groups provider for another group", groupsP.ID, h, ErrNotFound},
		{"group share for its group", shared.ID, g, nil},
		{"friends provider without a group", friendsP.ID, "", nil},
	} {
		if err := ask(c.providerID, c.group); !errors.Is(err, c.want) {
			t.Errorf("%s: err = %v, want %v", c.name, err, c.want)
		}
	}
}

// Accepting different terms, the owner's answer to a request or the requester's to a counter, adds a
// share and leaves the ones the borrower already has, `auto` or `ask`, as they were.
func TestShareRequestAcceptKeepsExistingShares(t *testing.T) {
	f := newFixture(t)
	alice, bob := f.user("alice"), f.user("bob")
	f.befriend(alice, bob)
	p := f.provider(alice, visibilityFriends)
	existing := []string{
		f.share(alice, p.ID, toUser(bob), approvalAuto, f.terms("model-a")).ID,
		f.share(alice, p.ID, toUser(bob), approvalAsk, f.terms("model-a")).ID,
	}
	type snapshot struct {
		share   share
		updated time.Time
	}
	snapshots := func() []snapshot {
		t.Helper()
		out := make([]snapshot, len(existing))
		for i, id := range existing {
			sh, err := f.s.getShare(f.ctx, bob, id)
			if err != nil {
				t.Fatal(err)
			}
			out[i].share = sh
			if err := f.pool.QueryRow(f.ctx, `SELECT updated_at FROM shares WHERE id = $1`, id).Scan(&out[i].updated); err != nil {
				t.Fatal(err)
			}
		}
		return out
	}
	before := snapshots()
	if before[0].share.Status != statusActive || before[1].share.ApprovalMode != approvalAsk {
		t.Fatalf("existing shares = %+v", before)
	}

	for _, countered := range []bool{false, true} {
		r, err := f.s.createShareRequest(f.ctx, bob, shareRequestCreate{ProviderID: p.ID, Terms: f.terms("model-b")})
		if err != nil {
			t.Fatal(err)
		}
		decider := alice
		if countered {
			if _, err := f.s.counterShareRequest(f.ctx, alice, r.ID, f.terms("model-a", "model-b")); err != nil {
				t.Fatal(err)
			}
			decider = bob
		}
		if r, err = f.s.acceptShareRequest(f.ctx, decider, r.ID); err != nil {
			t.Fatal(err)
		}
		if r.ShareID == "" || slices.Contains(existing, r.ShareID) {
			t.Fatalf("countered=%v: accepted request share = %q, want a new share", countered, r.ShareID)
		}
		if after := snapshots(); !reflect.DeepEqual(after, before) {
			t.Fatalf("countered=%v: existing shares changed:\n%+v\nwant\n%+v", countered, after, before)
		}
	}
}
