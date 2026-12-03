package resource

import "testing"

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
	body := func(user, id, want string) {
		t.Helper()
		var got string
		if err := f.pool.QueryRow(f.ctx, `SELECT COALESCE(string_agg(body, ' | '), '') FROM notifications
			WHERE user_id = $1 AND subject_id = $2 AND kind = 'share_request_decided'`, user, id).Scan(&got); err != nil {
			t.Fatal(err)
		}
		if got != want {
			t.Fatalf("body = %q, want %q", got, want)
		}
	}

	id := ask("")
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
	var created string
	if err := f.pool.QueryRow(f.ctx, `SELECT body FROM notifications
		WHERE user_id = $1 AND subject_id = $2 AND kind = 'share_request'`, alice, id).Scan(&created); err != nil {
		t.Fatal(err)
	}
	if want := `Someone asked to use one of your providers for the group "Team "A" \ B". ` +
		"Accepting shares it with every member of that group."; created != want {
		t.Fatalf("created body = %q, want %q", created, want)
	}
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
