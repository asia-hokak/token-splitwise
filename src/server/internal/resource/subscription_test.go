package resource

import (
	"bytes"
	"context"
	"errors"
	"fmt"
	"maps"
	"net/http"
	"slices"
	"strings"
	"testing"
	"time"

	"github.com/asia-hokak/token-splitwise/server/internal/accounting"
	"github.com/asia-hokak/token-splitwise/server/internal/storage"
)

func strp(s string) *string { return &s }

func (f *fixture) subscriptionInput(kind string) providerCreate {
	in := providerCreate{Kind: kind, DisplayName: "Plan", Credential: "synthetic-credential",
		Models: []string{"model-a", "model-b"}, Visibility: visibilityFriends, Subscription: true}
	switch kind {
	case kindGitHubCopilot:
		in.CredentialType = credentialOAuth
		in.WireAPIs = map[string]string{"model-a": "chat_completions", "model-b": "anthropic_messages"}
	case kindChatGPTCodex:
		expires := f.now.Add(time.Hour)
		in.CredentialType, in.CredentialExpiresAt, in.CredentialAccountID = credentialOAuth, &expires, strp("synthetic-account")
	case kindOpenCodeGo:
		in.WireAPIs = map[string]string{"model-a": "anthropic_messages", "model-b": "responses"}
	}
	return in
}

func (f *fixture) subscriptionProvider(owner, kind string, mutate func(*providerCreate)) provider {
	f.t.Helper()
	in := f.subscriptionInput(kind)
	if mutate != nil {
		mutate(&in)
	}
	p, err := f.s.createProvider(f.ctx, owner, in)
	if err != nil {
		f.t.Fatalf("createProvider(%s): %v", kind, err)
	}
	return p
}

func (f *fixture) codexProvider(owner string, expiresAt time.Time) provider {
	return f.subscriptionProvider(owner, kindChatGPTCodex, func(in *providerCreate) { in.CredentialExpiresAt = &expiresAt })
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
	p := f.subscriptionProvider(alice, kindOpenCodeGo, nil)

	a, err := f.s.Admit(f.ctx, alice, p.ID, "model-b", AdmitRequest{})
	if err != nil {
		t.Fatal(err)
	}
	if a.WireAPI != "responses" || a.CredentialType != "api_key" || a.AccountID != nil {
		t.Fatalf("admission = %q, %q, %q", a.WireAPI, a.CredentialType, a.AccountID)
	}

	copilot := f.subscriptionProvider(alice, kindGitHubCopilot, nil)
	if a, err = f.s.Admit(f.ctx, alice, copilot.ID, "model-b", AdmitRequest{}); err != nil || a.WireAPI != "anthropic_messages" {
		t.Fatalf("copilot admission = %q, %v", a.WireAPI, err)
	}
	claude := f.provider(alice, visibilityPrivate)
	if a, err = f.s.Admit(f.ctx, alice, claude.ID, "model-a", AdmitRequest{}); err != nil || a.WireAPI != "" {
		t.Fatalf("anthropic admission = %q, %v", a.WireAPI, err)
	}
}

func TestCreateSubscriptionProviderValidation(t *testing.T) {
	f := newFixture(t)
	f.s.guard.resolver = &fakeResolver{records: map[string][]string{
		"api.githubcopilot.com": {"8.8.8.8"}, "api.business.githubcopilot.com": {"8.8.8.8"},
		"githubcopilot.com": {"8.8.8.8"}, "chatgpt.com": {"8.8.8.8"}, "api.chatgpt.com": {"8.8.8.8"},
		"example.com": {"8.8.8.8"},
	}}
	alice := f.user("alice")
	atLength := func(n int) *string { return strp(strings.Repeat("a", n)) }
	expires := f.now.Add(time.Hour)

	tests := []struct {
		name, kind, field string
		mutate            func(*providerCreate)
	}{
		{"copilot with an api key", kindGitHubCopilot, "credential_type", func(in *providerCreate) { in.CredentialType = "" }},
		{"codex with an api key", kindChatGPTCodex, "credential_type", func(in *providerCreate) { in.CredentialType = credentialAPIKey }},
		{"go with oauth", kindOpenCodeGo, "credential_type", func(in *providerCreate) { in.CredentialType = credentialOAuth }},
		{"anthropic with oauth", kindAnthropic, "credential_type", func(in *providerCreate) { in.CredentialType = credentialOAuth }},
		{"unknown credential type", kindOpenAI, "credential_type", func(in *providerCreate) { in.CredentialType = "bearer" }},
		{"copilot not a subscription", kindGitHubCopilot, "subscription", func(in *providerCreate) { in.Subscription = false }},
		{"codex not a subscription", kindChatGPTCodex, "subscription", func(in *providerCreate) { in.Subscription = false }},
		{"go not a subscription", kindOpenCodeGo, "subscription", func(in *providerCreate) { in.Subscription = false }},
		{"codex without an expiry", kindChatGPTCodex, "credential_expires_at", func(in *providerCreate) { in.CredentialExpiresAt = nil }},
		{"copilot with an expiry", kindGitHubCopilot, "credential_expires_at", func(in *providerCreate) { in.CredentialExpiresAt = &expires }},
		{"openai with an expiry", kindOpenAI, "credential_expires_at", func(in *providerCreate) { in.CredentialExpiresAt = &expires }},
		{"codex without an account id", kindChatGPTCodex, "credential_account_id", func(in *providerCreate) { in.CredentialAccountID = nil }},
		{"codex with an empty account id", kindChatGPTCodex, "credential_account_id", func(in *providerCreate) { in.CredentialAccountID = atLength(0) }},
		{"codex with a 257-character account id", kindChatGPTCodex, "credential_account_id", func(in *providerCreate) { in.CredentialAccountID = atLength(257) }},
		{"go with an account id", kindOpenCodeGo, "credential_account_id", func(in *providerCreate) { in.CredentialAccountID = atLength(1) }},
		{"go without wire apis", kindOpenCodeGo, "wire_apis", func(in *providerCreate) { in.WireAPIs = nil }},
		{"go with a model missing", kindOpenCodeGo, "wire_apis", func(in *providerCreate) { delete(in.WireAPIs, "model-b") }},
		{"go with an extra model", kindOpenCodeGo, "wire_apis", func(in *providerCreate) { in.WireAPIs["model-c"] = "responses" }},
		{"go with an unknown wire api", kindOpenCodeGo, "wire_apis", func(in *providerCreate) { in.WireAPIs["model-a"] = "completions" }},
		{"copilot without wire apis", kindGitHubCopilot, "wire_apis", func(in *providerCreate) { in.WireAPIs = nil }},
		{"copilot with a model missing", kindGitHubCopilot, "wire_apis", func(in *providerCreate) { delete(in.WireAPIs, "model-a") }},
		{"copilot with an unknown wire api", kindGitHubCopilot, "wire_apis", func(in *providerCreate) { in.WireAPIs["model-a"] = "messages" }},
		{"codex with wire apis", kindChatGPTCodex, "wire_apis", func(in *providerCreate) { in.WireAPIs = map[string]string{} }},
		{"go with a base url", kindOpenCodeGo, "base_url", func(in *providerCreate) { in.BaseURL = "https://opencode.ai/inference/go" }},
		{"copilot on another host", kindGitHubCopilot, "base_url", func(in *providerCreate) { in.BaseURL = "https://example.com" }},
		{"copilot on the bare domain", kindGitHubCopilot, "base_url", func(in *providerCreate) { in.BaseURL = "https://githubcopilot.com" }},
		{"copilot over http", kindGitHubCopilot, "base_url", func(in *providerCreate) { in.BaseURL = "http://api.githubcopilot.com" }},
		{"copilot on another port", kindGitHubCopilot, "base_url", func(in *providerCreate) { in.BaseURL = "https://api.githubcopilot.com:8443" }},
		{"copilot on a lookalike host", kindGitHubCopilot, "base_url", func(in *providerCreate) { in.BaseURL = "https://api.githubcopilot.com.example.com" }},
		{"codex on a subdomain", kindChatGPTCodex, "base_url", func(in *providerCreate) { in.BaseURL = "https://api.chatgpt.com" }},
		{"codex with a trailing dot", kindChatGPTCodex, "base_url", func(in *providerCreate) { in.BaseURL = "https://chatgpt.com./backend-api/codex" }},
	}
	for _, tt := range tests {
		t.Run(tt.name, func(t *testing.T) {
			in := f.subscriptionInput(tt.kind)
			tt.mutate(&in)
			_, err := f.s.createProvider(f.ctx, alice, in)
			wantFields(t, err, tt.field)
		})
	}

	for _, tc := range []struct {
		name, kind string
		mutate     func(*providerCreate)
		baseURL    string
	}{
		{"copilot default", kindGitHubCopilot, func(*providerCreate) {}, ""},
		{"copilot api host", kindGitHubCopilot, func(in *providerCreate) { in.BaseURL = "https://api.githubcopilot.com/" }, "https://api.githubcopilot.com"},
		{"copilot subdomain", kindGitHubCopilot, func(in *providerCreate) { in.BaseURL = "https://api.business.githubcopilot.com" }, "https://api.business.githubcopilot.com"},
		{"copilot test-only host", kindGitHubCopilot, func(in *providerCreate) { in.BaseURL = "http://127.0.0.1:8443/v1" }, "http://127.0.0.1:8443/v1"},
		{"codex path", kindChatGPTCodex, func(in *providerCreate) { in.BaseURL = "https://chatgpt.com:443/backend-api/codex" }, "https://chatgpt.com:443/backend-api/codex"},
		{"codex test-only host", kindChatGPTCodex, func(in *providerCreate) { in.BaseURL = "http://127.0.0.1:8443" }, "http://127.0.0.1:8443"},
		{"codex 1-character account id", kindChatGPTCodex, func(in *providerCreate) { in.CredentialAccountID = atLength(1) }, ""},
		{"codex 256-character account id", kindChatGPTCodex, func(in *providerCreate) { in.CredentialAccountID = atLength(256) }, ""},
		{"go explicit api key", kindOpenCodeGo, func(in *providerCreate) { in.CredentialType = credentialAPIKey }, ""},
		{"anthropic base url ignored", kindAnthropic, func(in *providerCreate) { in.BaseURL = "https://example.com" }, ""},
	} {
		t.Run("accepts "+tc.name, func(t *testing.T) {
			p := f.subscriptionProvider(alice, tc.kind, tc.mutate)
			if p.BaseURL != tc.baseURL {
				t.Fatalf("base_url = %q, want %q", p.BaseURL, tc.baseURL)
			}
		})
	}
}

func TestSubscriptionProviderShape(t *testing.T) {
	f := newFixture(t)
	alice := f.user("alice")
	codex := f.subscriptionProvider(alice, kindChatGPTCodex, nil)
	goProvider := f.subscriptionProvider(alice, kindOpenCodeGo, nil)
	copilot := f.subscriptionProvider(alice, kindGitHubCopilot, nil)
	claude := f.provider(alice, visibilityPrivate)

	base := []string{"id", "kind", "display_name", "models", "visibility", "subscription", "credential_set",
		"credential_type", "created_at"}
	for _, tc := range []struct {
		id, credentialType string
		extra              []string
	}{
		{codex.ID, "oauth", []string{"credential_expires_at"}},
		{goProvider.ID, "api_key", []string{"wire_apis"}},
		{copilot.ID, "oauth", []string{"wire_apis"}},
		{claude.ID, "api_key", nil},
	} {
		out := f.want(http.StatusOK, alice, "GET", "/providers/"+tc.id, "")
		onlyKeys(t, out, append(base, tc.extra...)...)
		for _, k := range append(base, tc.extra...) {
			if _, ok := out[k]; !ok {
				t.Fatalf("%s: missing %q in %v", tc.id, k, out)
			}
		}
		if out["credential_type"] != tc.credentialType {
			t.Fatalf("%s: credential_type = %v", tc.id, out["credential_type"])
		}
	}
	out := f.want(http.StatusOK, alice, "GET", "/providers/"+codex.ID, "")
	if out["credential_expires_at"] != f.now.Add(time.Hour).Format(time.RFC3339Nano) {
		t.Fatalf("credential_expires_at = %v", out["credential_expires_at"])
	}
	out = f.want(http.StatusOK, alice, "GET", "/providers/"+goProvider.ID, "")
	if w, _ := out["wire_apis"].(obj); w["model-a"] != "anthropic_messages" || w["model-b"] != "responses" || len(w) != 2 {
		t.Fatalf("wire_apis = %v", out["wire_apis"])
	}
	out = f.want(http.StatusOK, alice, "GET", "/providers/"+copilot.ID, "")
	if w, _ := out["wire_apis"].(obj); w["model-a"] != "chat_completions" || w["model-b"] != "anthropic_messages" || len(w) != 2 {
		t.Fatalf("copilot wire_apis = %v", out["wire_apis"])
	}

	created := f.want(http.StatusCreated, alice, "POST", "/providers", fmt.Sprintf(`{"kind": "chatgpt_codex",
		"display_name": "Codex", "credential": "synthetic-credential", "models": ["m"], "visibility": "private",
		"subscription": true, "credential_type": "oauth", "credential_expires_at": %q,
		"credential_account_id": "synthetic-account"}`, f.now.Add(time.Hour).Format(time.RFC3339)))
	if _, ok := created["credential_account_id"]; ok || created["credential_type"] != "oauth" {
		t.Fatalf("created = %v", created)
	}
}

func TestUpdateSubscriptionProviderValidation(t *testing.T) {
	f := newFixture(t)
	alice := f.user("alice")
	codex := f.subscriptionProvider(alice, kindChatGPTCodex, nil)
	goProvider := f.subscriptionProvider(alice, kindOpenCodeGo, nil)
	copilot := f.subscriptionProvider(alice, kindGitHubCopilot, nil)
	claude := f.provider(alice, visibilityPrivate)
	later := f.now.Add(2 * time.Hour)
	no := false

	tests := []struct {
		name, id, field string
		in              providerUpdate
	}{
		{"codex credential without an expiry", codex.ID, "credential_expires_at", providerUpdate{Credential: strp("synthetic-2")}},
		{"codex expiry without a credential", codex.ID, "credential_expires_at", providerUpdate{CredentialExpiresAt: &later}},
		{"codex account id without a credential", codex.ID, "credential_account_id", providerUpdate{CredentialAccountID: strp("synthetic-2")}},
		{"codex 257-character account id", codex.ID, "credential_account_id", providerUpdate{Credential: strp("synthetic-2"),
			CredentialExpiresAt: &later, CredentialAccountID: strp(strings.Repeat("a", 257))}},
		{"codex empty account id", codex.ID, "credential_account_id", providerUpdate{Credential: strp("synthetic-2"),
			CredentialExpiresAt: &later, CredentialAccountID: strp("")}},
		{"copilot expiry", copilot.ID, "credential_expires_at", providerUpdate{Credential: strp("synthetic-2"), CredentialExpiresAt: &later}},
		{"copilot account id", copilot.ID, "credential_account_id", providerUpdate{Credential: strp("synthetic-2"), CredentialAccountID: strp("a")}},
		{"copilot no longer a subscription", copilot.ID, "subscription", providerUpdate{Subscription: &no}},
		{"go models without wire apis", goProvider.ID, "wire_apis", providerUpdate{Models: []string{"model-a"}}},
		{"go wire apis without models", goProvider.ID, "wire_apis", providerUpdate{WireAPIs: map[string]string{"model-a": "responses"}}},
		{"go wire apis for other models", goProvider.ID, "wire_apis", providerUpdate{Models: []string{"model-a"},
			WireAPIs: map[string]string{"model-b": "responses"}}},
		{"copilot models without wire apis", copilot.ID, "wire_apis", providerUpdate{Models: []string{"model-a"}}},
		{"copilot wire apis without models", copilot.ID, "wire_apis", providerUpdate{WireAPIs: map[string]string{"model-a": "responses", "model-b": "responses"}}},
		{"copilot wire apis for other models", copilot.ID, "wire_apis", providerUpdate{Models: []string{"model-a"},
			WireAPIs: map[string]string{"model-b": "responses"}}},
		{"codex wire apis", codex.ID, "wire_apis", providerUpdate{Models: []string{"model-a"},
			WireAPIs: map[string]string{"model-a": "responses"}}},
		{"anthropic wire apis", claude.ID, "wire_apis", providerUpdate{Models: []string{"model-a"},
			WireAPIs: map[string]string{"model-a": "responses"}}},
	}
	for _, tt := range tests {
		t.Run(tt.name, func(t *testing.T) {
			_, err := f.s.updateProvider(f.ctx, alice, tt.id, tt.in)
			wantFields(t, err, tt.field)
		})
	}

	p, err := f.s.updateProvider(f.ctx, alice, codex.ID, providerUpdate{Credential: strp("synthetic-2"), CredentialExpiresAt: &later})
	if err != nil || !p.CredentialExpiresAt.Equal(later) {
		t.Fatalf("codex renewal = %v, %v", p.CredentialExpiresAt, err)
	}
	a, err := f.s.Admit(f.ctx, alice, codex.ID, "model-a", AdmitRequest{})
	if err != nil || string(a.Credential) != "synthetic-2" || string(a.AccountID) != "synthetic-account" {
		t.Fatalf("after a renewal that kept the account id: %q, %q, %v", a.Credential, a.AccountID, err)
	}
	if _, err := f.s.updateProvider(f.ctx, alice, codex.ID, providerUpdate{Credential: strp("synthetic-3"),
		CredentialExpiresAt: &later, CredentialAccountID: strp("synthetic-account-2")}); err != nil {
		t.Fatal(err)
	}
	if a, err = f.s.Admit(f.ctx, alice, codex.ID, "model-a", AdmitRequest{}); err != nil || string(a.AccountID) != "synthetic-account-2" {
		t.Fatalf("after a new account id: %q, %v", a.AccountID, err)
	}

	p, err = f.s.updateProvider(f.ctx, alice, goProvider.ID, providerUpdate{Models: []string{"model-a", "model-c"},
		WireAPIs: map[string]string{"model-a": "chat_completions", "model-c": "responses"}})
	if err != nil || len(p.WireAPIs) != 2 || p.WireAPIs["model-a"] != "chat_completions" || p.WireAPIs["model-c"] != "responses" {
		t.Fatalf("go models update = %v, %v", p.WireAPIs, err)
	}
	p, err = f.s.updateProvider(f.ctx, alice, copilot.ID, providerUpdate{Models: []string{"model-a"},
		WireAPIs: map[string]string{"model-a": "responses"}})
	if err != nil || len(p.WireAPIs) != 1 || p.WireAPIs["model-a"] != "responses" {
		t.Fatalf("copilot models update = %v, %v", p.WireAPIs, err)
	}
	if _, err := f.s.updateProvider(f.ctx, alice, copilot.ID, providerUpdate{Credential: strp("synthetic-2")}); err != nil {
		t.Fatalf("copilot new token: %v", err)
	}
}

func TestCredentialExpiryIsBounded(t *testing.T) {
	f := newFixture(t)
	alice := f.user("alice")
	codex := f.codexProvider(alice, f.now.Add(time.Hour))
	day := 24 * time.Hour

	for _, tc := range []struct {
		offset time.Duration
		ok     bool
	}{
		{-time.Hour, false},
		{-5*time.Minute - time.Second, false},
		{-5 * time.Minute, true},
		{-time.Minute, true},
		{29 * day, true},
		{30 * day, true},
		{30*day + time.Second, false},
		{31 * day, false},
	} {
		at := f.now.Add(tc.offset).Format(time.RFC3339)
		create := fmt.Sprintf(`{"kind": "chatgpt_codex", "display_name": "Codex", "credential": "synthetic-credential",
			"models": ["m"], "visibility": "private", "subscription": true, "credential_type": "oauth",
			"credential_expires_at": %q, "credential_account_id": "synthetic-account"}`, at)
		patch := fmt.Sprintf(`{"credential": "synthetic-2", "credential_expires_at": %q}`, at)
		if tc.ok {
			f.want(http.StatusCreated, alice, "POST", "/providers", create)
			f.want(http.StatusOK, alice, "PATCH", "/providers/"+codex.ID, patch)
		} else {
			f.invalid("credential_expires_at", alice, "POST", "/providers", create)
			f.invalid("credential_expires_at", alice, "PATCH", "/providers/"+codex.ID, patch)
		}
	}
}

func TestAccountIDCannotBeSwappedWithTheCredential(t *testing.T) {
	s := newTestSealer(t)
	credCT, credNonce, version, err := s.seal(testProviderID, testCredential)
	if err != nil {
		t.Fatal(err)
	}
	acctCT, acctNonce, _, err := s.seal(accountIDAAD(testProviderID), []byte("synthetic-account"))
	if err != nil {
		t.Fatal(err)
	}
	if _, _, err := s.openSealed(testProviderID, credentialRow{ciphertext: credCT, nonce: credNonce,
		accountCiphertext: acctCT, accountNonce: acctNonce, version: version}); err != nil {
		t.Fatalf("in place: %v", err)
	}
	if _, _, err := s.openSealed(testProviderID, credentialRow{ciphertext: acctCT, nonce: acctNonce,
		accountCiphertext: credCT, accountNonce: credNonce, version: version}); !errors.Is(err, errCredentialSeal) {
		t.Fatalf("swapped: err = %v, want errCredentialSeal", err)
	}
}

func TestCheckCredentialsCoversTheAccountID(t *testing.T) {
	f := newFixture(t)
	alice := f.user("alice")
	good, bad := f.codexProvider(alice, f.now.Add(time.Hour)), f.codexProvider(alice, f.now.Add(time.Hour))
	f.exec(`UPDATE providers SET credential_account_id_ciphertext = (SELECT credential_account_id_ciphertext
		FROM providers WHERE id = $2) WHERE id = $1`, bad.ID, good.ID)
	captureLogs(t)
	if err := f.s.CheckCredentials(f.ctx); err != nil {
		t.Fatal(err)
	}
	for id, want := range map[string]bool{good.ID: true, bad.ID: false} {
		if p, err := f.s.getProvider(f.ctx, alice, id); err != nil || p.CredentialSet != want {
			t.Fatalf("credential_set = %v, %v; want %v", p.CredentialSet, err, want)
		}
	}
	_, err := f.s.Admit(f.ctx, alice, bad.ID, "model-a", AdmitRequest{})
	wantErr(t, err, ErrCredentialUnavailable)
}

func TestDeletingACodexProviderWipesItsAccountID(t *testing.T) {
	f := newFixture(t)
	alice := f.user("alice")
	p := f.codexProvider(alice, f.now.Add(time.Hour))
	if err := f.s.deleteProvider(f.ctx, alice, p.ID); err != nil {
		t.Fatal(err)
	}
	var ct, nonce []byte
	if err := f.pool.QueryRow(f.ctx, `SELECT credential_account_id_ciphertext, credential_account_id_nonce
		FROM providers WHERE id = $1`, p.ID).Scan(&ct, &nonce); err != nil {
		t.Fatal(err)
	}
	if string(ct) != "\x00" && !bytes.Equal(ct, []byte{0}) || !bytes.Equal(nonce, []byte{0}) {
		t.Fatalf("account id after delete = %x, %x", ct, nonce)
	}
}

func TestCodexShareCannotCapOutput(t *testing.T) {
	f := newFixture(t)
	alice, bob := f.user("alice"), f.user("bob")
	f.befriend(alice, bob)
	codex := f.codexProvider(alice, f.now.Add(time.Hour))
	claude := f.provider(alice, visibilityFriends)
	capped := f.terms()
	capped.MaxOutputTokens = intp(100)

	_, err := f.s.createShare(f.ctx, alice, shareCreate{ProviderID: codex.ID, Grantee: toUser(bob), ApprovalMode: approvalAuto, Terms: capped})
	wantFields(t, err, "max_output_tokens")
	f.share(alice, claude.ID, toUser(bob), approvalAuto, capped)

	sh := f.share(alice, codex.ID, toUser(bob), approvalAuto, f.terms())
	_, err = f.s.updateShare(f.ctx, alice, sh.ID, shareUpdate{SetMaxOutputTokens: true, MaxOutputTokens: intp(100)})
	wantFields(t, err, "max_output_tokens")
	if _, err := f.s.updateShare(f.ctx, alice, sh.ID, shareUpdate{SetMaxOutputTokens: true}); err != nil {
		t.Fatalf("clearing the cap: %v", err)
	}

	_, err = f.s.createShareRequest(f.ctx, bob, shareRequestCreate{ProviderID: codex.ID, Terms: capped})
	wantFields(t, err, "max_output_tokens")
	req, err := f.s.createShareRequest(f.ctx, bob, shareRequestCreate{ProviderID: codex.ID, Terms: f.terms()})
	if err != nil {
		t.Fatal(err)
	}
	_, err = f.s.counterShareRequest(f.ctx, alice, req.ID, capped)
	wantFields(t, err, "max_output_tokens")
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
		a, err := f.s.Admit(f.ctx, alice, p.ID, "model-a", AdmitRequest{})
		if err != nil {
			t.Fatal(err)
		}
		f.reportProblem(a, expired)
	}
	const refused = "Provider needs attention: Claude refused its stored credential. Re-enter or reconnect it."
	const lapsed = "Provider needs attention: Claude's sign-in expired. Open OpenCode to renew it."

	problem(false)
	problem(true)
	if got := notices(); got != refused {
		t.Fatalf("after two problems: %q", got)
	}
	var subjectType string
	if err := f.pool.QueryRow(f.ctx, `SELECT subject_type FROM notifications WHERE subject_id = $1`, p.ID).Scan(&subjectType); err != nil || subjectType != "provider" {
		t.Fatalf("subject_type = %q, %v", subjectType, err)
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

// reportProblem is the proxy's report that the credential admission a used failed.
func (f *fixture) reportProblem(a Admission, expired bool) {
	f.t.Helper()
	if err := f.s.CredentialProblem(f.ctx, a.ProviderID, a.CredentialNonce, expired); err != nil {
		f.t.Fatal(err)
	}
}

// A request admitted with the old credential can fail after the owner stored a new one; that
// failure must neither notify about the new credential nor use up its one notice.
func TestCredentialProblemIgnoresAReplacedCredential(t *testing.T) {
	f := newFixture(t)
	alice, bob := f.user("alice"), f.user("bob")
	f.befriend(alice, bob)
	admit := func(user, id string, wantErr error) Admission {
		t.Helper()
		a, err := f.s.Admit(f.ctx, user, id, "model-a", AdmitRequest{})
		if !errors.Is(err, wantErr) {
			t.Fatalf("Admit = %v, want %v", err, wantErr)
		}
		return a
	}
	check := func(providerID, want string, wantNotified bool) {
		t.Helper()
		if got := f.notices(alice, providerID, "provider_credential_problem"); got != want {
			t.Fatalf("notices = %q, want %q", got, want)
		}
		var notified bool
		if err := f.pool.QueryRow(f.ctx, `SELECT credential_problem_notified FROM providers WHERE id = $1`,
			providerID).Scan(&notified); err != nil || notified != wantNotified {
			t.Fatalf("credential_problem_notified = %v, %v; want %v", notified, err, wantNotified)
		}
	}

	claude := f.provider(alice, visibilityPrivate)
	old := admit(alice, claude.ID, nil)
	if _, err := f.s.updateProvider(f.ctx, alice, claude.ID, providerUpdate{Credential: strp("synthetic-credential-2")}); err != nil {
		t.Fatal(err)
	}
	f.reportProblem(old, false)
	check(claude.ID, "", false)
	current := admit(alice, claude.ID, nil)
	f.reportProblem(current, false)
	f.reportProblem(current, false)
	check(claude.ID, "Provider needs attention: Claude refused its stored credential. Re-enter or reconnect it.", true)

	codex := f.codexProvider(alice, f.now)
	sh := f.share(alice, codex.ID, toUser(bob), approvalAuto, f.terms())
	old = admit(bob, sh.ID, ErrCredentialExpired)
	renewed := f.now.Add(time.Hour)
	if _, err := f.s.updateProvider(f.ctx, alice, codex.ID, providerUpdate{Credential: strp("synthetic-credential-2"),
		CredentialExpiresAt: &renewed}); err != nil {
		t.Fatal(err)
	}
	f.reportProblem(old, true)
	check(codex.ID, "", false)
	f.exec(`UPDATE providers SET credential_expires_at = $2 WHERE id = $1`, codex.ID, f.now)
	current = admit(bob, sh.ID, ErrCredentialExpired)
	f.reportProblem(current, true)
	f.reportProblem(current, true)
	check(codex.ID, "Provider needs attention: Plan's sign-in expired. Open OpenCode to renew it.", true)
}

func TestAdmitReservesCodexOutputUpToTheModelsMaximumOrTheWholeHeadroom(t *testing.T) {
	f := newFixture(t)
	alice, bob := f.user("alice"), f.user("bob")
	f.befriend(alice, bob)
	f.s.capabilities = func(kind, model string) (accounting.ModelCapabilities, bool) {
		if model == "model-a" {
			return accounting.ModelCapabilities{MaxOutputTokens: 128_000}, true
		}
		return accounting.ModelCapabilities{}, false
	}
	var asked int
	estimate := func(nanos int64) AdmitRequest {
		return AdmitRequest{MaxOutputTokens: 100, Estimate: func(_ context.Context, _ storage.Querier, _ string, maxOutput int) (accounting.Money, bool) {
			asked = maxOutput
			return accounting.FromNanos(nanos), true
		}}
	}
	terms := f.terms("model-a", "model-b")
	terms.USDLimit = usd("1")
	codex := f.share(alice, f.subscriptionProvider(alice, kindChatGPTCodex, nil).ID, toUser(bob), approvalAuto, terms)
	copilot := f.share(alice, f.subscriptionProvider(alice, kindGitHubCopilot, nil).ID, toUser(bob), approvalAuto, terms)

	a, err := f.s.Admit(f.ctx, bob, codex.ID, "model-a", estimate(100_000_000))
	if err != nil || asked != 128_000 || a.ReservedNano != 100_000_000 {
		t.Fatalf("known model: asked %d, reserved %d, %v; want the model's 128,000 and the estimate", asked, a.ReservedNano, err)
	}
	if err := f.s.Release(f.ctx, codex.ID, a.ReservedNano); err != nil {
		t.Fatal(err)
	}

	f.exec(`UPDATE shares SET spent_nano = 400000000 WHERE id = $1`, codex.ID)
	_, err = f.s.Admit(f.ctx, bob, codex.ID, "model-b", estimate(600_000_001))
	wantErr(t, err, ErrLimitCannotCover)
	a, err = f.s.Admit(f.ctx, bob, codex.ID, "model-b", estimate(100_000_000))
	if err != nil || asked != 0 || a.ReservedNano != 600_000_000 {
		t.Fatalf("unknown model: asked %d, reserved %d, %v; want the prompt alone priced and the whole 0.6 USD left reserved", asked, a.ReservedNano, err)
	}
	_, err = f.s.Admit(f.ctx, bob, codex.ID, "model-a", estimate(1))
	wantErr(t, err, ErrLimitExhausted)

	a, err = f.s.Admit(f.ctx, bob, copilot.ID, "model-a", estimate(100_000_000))
	if err != nil || asked != 100 || a.ReservedNano != 100_000_000 {
		t.Fatalf("copilot: asked %d, reserved %d, %v; want the request's 100 and the estimate", asked, a.ReservedNano, err)
	}
}

func TestACappedCodexShareAllowsTwoConcurrentRequestsWhenTheHeadroomCoversBoth(t *testing.T) {
	f := newFixture(t)
	alice, bob := f.user("alice"), f.user("bob")
	f.befriend(alice, bob)
	var asked []int
	estimate := func(nanos int64) AdmitRequest {
		return AdmitRequest{Estimate: func(_ context.Context, _ storage.Querier, _ string, maxOutput int) (accounting.Money, bool) {
			asked = append(asked, maxOutput)
			return accounting.FromNanos(nanos), true
		}}
	}
	models := []string{"gpt-6-luna", "gpt-6.2-sol", "no-such-model"}
	p := f.subscriptionProvider(alice, kindChatGPTCodex, func(in *providerCreate) { in.Models = models })
	terms := f.terms(models...)
	terms.USDLimit = usd("1")
	codex := f.share(alice, p.ID, toUser(bob), approvalAuto, terms)

	first, err := f.s.Admit(f.ctx, bob, codex.ID, "gpt-6-luna", estimate(400_000_000))
	if err != nil {
		t.Fatal(err)
	}
	second, err := f.s.Admit(f.ctx, bob, codex.ID, "gpt-6.2-sol", estimate(400_000_000))
	if err != nil {
		t.Fatalf("second request while the first is held: %v; want admitted, 0.8 of 1 USD reserved", err)
	}
	if first.ReservedNano != 400_000_000 || second.ReservedNano != 400_000_000 || !slices.Equal(asked, []int{128_000, 128_000}) {
		t.Fatalf("reserved %d and %d at max output %v; want each estimate at the models' 128,000", first.ReservedNano, second.ReservedNano, asked)
	}
	for _, a := range []Admission{first, second} {
		if err := f.s.Release(f.ctx, codex.ID, a.ReservedNano); err != nil {
			t.Fatal(err)
		}
	}

	unknown, err := f.s.Admit(f.ctx, bob, codex.ID, "no-such-model", estimate(400_000_000))
	if err != nil || unknown.ReservedNano != 1_000_000_000 {
		t.Fatalf("model without a row: reserved %d, %v; want the whole 1 USD headroom", unknown.ReservedNano, err)
	}
	_, err = f.s.Admit(f.ctx, bob, codex.ID, "gpt-6-luna", estimate(400_000_000))
	wantErr(t, err, ErrLimitExhausted)
}

func TestUsableModelsCarryTheWireAPI(t *testing.T) {
	f := newFixture(t)
	alice, bob := f.user("alice"), f.user("bob")
	f.befriend(alice, bob)
	p := f.subscriptionProvider(alice, kindOpenCodeGo, nil)
	sh := f.share(alice, p.ID, toUser(bob), approvalAuto, f.terms("model-b"))
	claude := f.provider(alice, visibilityPrivate)

	wires := func(user string) map[string]string {
		models, err := f.s.UsableModels(f.ctx, user)
		if err != nil {
			t.Fatal(err)
		}
		out := map[string]string{}
		for _, m := range models {
			out[m.ID] = m.WireAPI
		}
		return out
	}
	if got, want := wires(alice), map[string]string{p.ID + "/model-a": "anthropic_messages", p.ID + "/model-b": "responses",
		claude.ID + "/model-a": "", claude.ID + "/model-b": ""}; !maps.Equal(got, want) {
		t.Fatalf("alice's wire APIs = %v, want %v", got, want)
	}
	if got, want := wires(bob), map[string]string{sh.ID + "/model-b": "responses"}; !maps.Equal(got, want) {
		t.Fatalf("bob's wire APIs = %v, want %v", got, want)
	}
}
