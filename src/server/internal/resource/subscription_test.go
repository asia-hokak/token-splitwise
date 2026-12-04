package resource

import (
	"bytes"
	"testing"
	"time"
)

// codexProvider turns a fresh provider into a chatgpt_codex one whose token expires at expiresAt.
func (f *fixture) codexProvider(owner string, expiresAt time.Time) provider {
	f.t.Helper()
	p := f.provider(owner, visibilityFriends)
	ct, nonce, _, err := f.s.sealer.seal(accountIDAAD(p.ID), []byte("synthetic-account"))
	if err != nil {
		f.t.Fatal(err)
	}
	f.exec(`UPDATE providers SET kind = 'chatgpt_codex', subscription = true, credential_type = 'oauth',
		credential_expires_at = $2, credential_account_id_ciphertext = $3, credential_account_id_nonce = $4
		WHERE id = $1`, p.ID, expiresAt, ct, nonce)
	return p
}

func TestAdmitRefusesAnExpiredCredential(t *testing.T) {
	f := newFixture(t)
	alice, bob := f.user("alice"), f.user("bob")
	f.befriend(alice, bob)
	p := f.codexProvider(alice, f.now)
	terms := f.terms()
	terms.USDLimit, terms.RequestLimit = usd("1"), intp(5)
	sh := f.share(alice, p.ID, toUser(bob), approvalAuto, terms)

	for _, tc := range []struct{ name, user, id string }{{"share", bob, sh.ID}, {"own provider", alice, p.ID}} {
		t.Run(tc.name, func(t *testing.T) {
			a, err := f.s.Admit(f.ctx, tc.user, tc.id, "model-a", priced(1000))
			wantErr(t, err, ErrCredentialExpired)
			if a.Credential != nil || a.AccountID != nil || a.ReservedNano != 0 {
				t.Fatal("secrets or a reservation returned with a refusal")
			}
			if a.ProviderID != p.ID {
				t.Fatalf("ProviderID = %q, want %q", a.ProviderID, p.ID)
			}
		})
	}
	if reserved, _, used := f.reservation(sh.ID); reserved != 0 || used != 0 {
		t.Fatalf("reserved = %d, requests_used = %d; want nothing taken", reserved, used)
	}

	f.exec(`UPDATE providers SET credential_expires_at = $2 WHERE id = $1`, p.ID, f.now.Add(time.Microsecond))
	a, err := f.s.Admit(f.ctx, bob, sh.ID, "model-a", priced(1000))
	if err != nil {
		t.Fatalf("Admit before expiry: %v", err)
	}
	if a.CredentialType != "oauth" || !bytes.Equal(a.AccountID, []byte("synthetic-account")) || a.WireAPI != "" {
		t.Fatalf("admission = %q, %q, %q", a.CredentialType, a.AccountID, a.WireAPI)
	}
}

func TestAdmitResolvesTheModelsWireAPI(t *testing.T) {
	f := newFixture(t)
	alice := f.user("alice")
	p := f.provider(alice, visibilityPrivate)
	f.exec(`UPDATE providers SET kind = 'opencode_go', subscription = true,
		wire_apis = '{"model-a": "anthropic_messages", "model-b": "responses"}' WHERE id = $1`, p.ID)

	a, err := f.s.Admit(f.ctx, alice, p.ID, "model-b", AdmitRequest{})
	if err != nil {
		t.Fatal(err)
	}
	if a.WireAPI != "responses" || a.CredentialType != "api_key" || a.AccountID != nil {
		t.Fatalf("admission = %q, %q, %q", a.WireAPI, a.CredentialType, a.AccountID)
	}
}

func TestCredentialProblemNotifiesTheOwnerOnce(t *testing.T) {
	f := newFixture(t)
	alice := f.user("alice")
	p := f.provider(alice, visibilityPrivate)
	notices := func() string {
		t.Helper()
		var got string
		if err := f.pool.QueryRow(f.ctx, `SELECT COALESCE(string_agg(title || ': ' || body, ' | ' ORDER BY id), '')
			FROM notifications WHERE user_id = $1 AND kind = 'provider_credential_problem'`, alice).Scan(&got); err != nil {
			t.Fatal(err)
		}
		return got
	}
	problem := func(expired bool) {
		t.Helper()
		if err := f.s.CredentialProblem(f.ctx, p.ID, expired); err != nil {
			t.Fatal(err)
		}
	}
	const refused = "Provider needs attention: Claude refused its stored credential. Re-enter or reconnect it."
	const lapsed = "Provider needs attention: Claude's sign-in expired. Open OpenCode to renew it."

	problem(false)
	problem(true)
	if got := notices(); got != refused {
		t.Fatalf("after two problems: %q", got)
	}

	name := "Claude"
	if _, err := f.s.updateProvider(f.ctx, alice, p.ID, providerUpdate{DisplayName: &name}); err != nil {
		t.Fatal(err)
	}
	problem(true)
	if got := notices(); got != refused {
		t.Fatalf("a PATCH without a credential re-armed it: %q", got)
	}

	credential := "synthetic-credential-2"
	if _, err := f.s.updateProvider(f.ctx, alice, p.ID, providerUpdate{Credential: &credential}); err != nil {
		t.Fatal(err)
	}
	problem(true)
	problem(true)
	if got := notices(); got != refused+" | "+lapsed {
		t.Fatalf("after a new credential: %q", got)
	}
}
