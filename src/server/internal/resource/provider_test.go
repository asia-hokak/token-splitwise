package resource

import (
	"errors"
	"fmt"
	"strings"
	"testing"
)

func TestProviderLifecycle(t *testing.T) {
	f := newFixture(t)
	alice, bob := f.user("alice"), f.user("bob")

	p, err := f.s.createProvider(f.ctx, alice, providerCreate{
		Kind: kindAnthropic, DisplayName: "Claude", BaseURL: "https://ignored.example.com",
		Credential: "synthetic-credential-one", Models: []string{"model-b", "model-a"}, Visibility: visibilityFriends,
	})
	if err != nil {
		t.Fatal(err)
	}
	if p.OwnerID != alice || p.BaseURL != "" || !p.CredentialSet || p.Visibility != visibilityFriends ||
		fmt.Sprint(p.Models) != "[model-a model-b]" {
		t.Fatalf("created %+v", p)
	}
	if strings.Contains(fmt.Sprintf("%+v", p), "synthetic-credential") {
		t.Fatal("provider value carries the credential")
	}
	var baseURL *string
	if err := f.pool.QueryRow(f.ctx, `SELECT base_url FROM providers WHERE id = $1`, p.ID).Scan(&baseURL); err != nil || baseURL != nil {
		t.Fatalf("first-party base_url stored as %v, %v; want NULL", baseURL, err)
	}

	second := f.provider(alice, visibilityPrivate)
	page, err := f.s.listProviders(f.ctx, alice, 1, "")
	if err != nil || len(page) != 2 || page[0].ID != second.ID {
		t.Fatalf("first page = %v, %v; want [second, extra]", page, err)
	}
	page, err = f.s.listProviders(f.ctx, alice, 1, page[0].ID)
	if err != nil || len(page) != 1 || page[0].ID != p.ID {
		t.Fatalf("second page = %v, %v", page, err)
	}

	newName, newCred := "Renamed", "synthetic-credential-two"
	up, err := f.s.updateProvider(f.ctx, alice, p.ID, providerUpdate{
		DisplayName: &newName, Credential: &newCred, Models: []string{"model-a", "model-c"},
	})
	if err != nil || up.DisplayName != "Renamed" || fmt.Sprint(up.Models) != "[model-a model-c]" {
		t.Fatalf("update = %+v, %v", up, err)
	}

	var ct, nonce []byte
	var version int
	if err := f.pool.QueryRow(f.ctx, `SELECT credential_ciphertext, credential_nonce, credential_key_version
		FROM providers WHERE id = $1`, p.ID).Scan(&ct, &nonce, &version); err != nil {
		t.Fatal(err)
	}
	if bytes := string(ct); strings.Contains(bytes, newCred) {
		t.Fatal("credential stored in plaintext")
	}
	if got, err := f.s.sealer.open(p.ID, ct, nonce, version); err != nil || string(got) != newCred {
		t.Fatalf("open with own id = %q, %v", got, err)
	}
	if _, err := f.s.sealer.open(second.ID, ct, nonce, version); err == nil {
		t.Fatal("ciphertext opened under another provider's id")
	}

	for name, err := range map[string]error{
		"get": func() error { _, err := f.s.getProvider(f.ctx, bob, p.ID); return err }(),
		"update": func() error {
			_, err := f.s.updateProvider(f.ctx, bob, p.ID, providerUpdate{DisplayName: &newName})
			return err
		}(),
		"delete": f.s.deleteProvider(f.ctx, bob, p.ID),
		"bad id": func() error { _, err := f.s.getProvider(f.ctx, alice, "not-a-uuid"); return err }(),
	} {
		t.Run("other user "+name, func(t *testing.T) { wantErr(t, err, ErrNotFound) })
	}

	if err := f.s.deleteProvider(f.ctx, alice, p.ID); err != nil {
		t.Fatal(err)
	}
	_, err = f.s.getProvider(f.ctx, alice, p.ID)
	wantErr(t, err, ErrNotFound)
	wantErr(t, f.s.deleteProvider(f.ctx, alice, p.ID), ErrNotFound)
	if page, _ := f.s.listProviders(f.ctx, alice, 50, ""); len(page) != 1 || page[0].ID != second.ID {
		t.Fatalf("list after delete = %v", page)
	}
}

func TestCreateProviderValidation(t *testing.T) {
	f := newFixture(t)
	alice, bob := f.user("alice"), f.user("bob")
	mine, theirs := f.group("mine", alice), f.group("theirs", bob)

	valid := func() providerCreate {
		return providerCreate{Kind: kindOpenAI, DisplayName: "GPT", Credential: "synthetic",
			Models: []string{"m"}, Visibility: visibilityPrivate}
	}
	many := make([]string, 101)
	for i := range many {
		many[i] = fmt.Sprint("m", i)
	}
	tests := []struct {
		name   string
		edit   func(*providerCreate)
		fields []string
	}{
		{"unknown kind", func(p *providerCreate) { p.Kind = "azure" }, []string{"kind"}},
		{"empty display name", func(p *providerCreate) { p.DisplayName = "" }, []string{"display_name"}},
		{"long display name", func(p *providerCreate) { p.DisplayName = strings.Repeat("x", 65) }, []string{"display_name"}},
		{"blank display name", func(p *providerCreate) { p.DisplayName = "   " }, []string{"display_name"}},
		{"whitespace display name", func(p *providerCreate) { p.DisplayName = "\t\n" }, []string{"display_name"}},
		{"empty credential", func(p *providerCreate) { p.Credential = "" }, []string{"credential"}},
		{"long credential", func(p *providerCreate) { p.Credential = strings.Repeat("x", 4097) }, []string{"credential"}},
		{"no models", func(p *providerCreate) { p.Models = nil }, []string{"models"}},
		{"duplicate models", func(p *providerCreate) { p.Models = []string{"m", "m"} }, []string{"models"}},
		{"empty model", func(p *providerCreate) { p.Models = []string{""} }, []string{"models"}},
		{"blank model", func(p *providerCreate) { p.Models = []string{"   "} }, []string{"models"}},
		{"one blank model", func(p *providerCreate) { p.Models = []string{"gpt-4o", "\t"} }, []string{"models"}},
		{"long model", func(p *providerCreate) { p.Models = []string{strings.Repeat("m", 201)} }, []string{"models"}},
		{"101 models", func(p *providerCreate) { p.Models = many }, []string{"models"}},
		{"unknown visibility", func(p *providerCreate) { p.Visibility = "public" }, []string{"visibility"}},
		{"groups on friends visibility", func(p *providerCreate) {
			p.Visibility, p.VisibleGroupIDs = visibilityFriends, []string{mine}
		}, []string{"visible_group_ids"}},
		{"groups visibility without groups", func(p *providerCreate) { p.Visibility = visibilityGroups }, []string{"visible_group_ids"}},
		{"malformed group id", func(p *providerCreate) {
			p.Visibility, p.VisibleGroupIDs = visibilityGroups, []string{"x"}
		}, []string{"visible_group_ids"}},
		{"group you are not in", func(p *providerCreate) {
			p.Visibility, p.VisibleGroupIDs = visibilityGroups, []string{mine, theirs}
		}, []string{"visible_group_ids"}},
		{"compatible without base_url", func(p *providerCreate) { p.Kind = kindOpenAICompatible }, []string{"base_url"}},
		{"compatible over http", func(p *providerCreate) {
			p.Kind, p.BaseURL = kindOpenAICompatible, "http://8.8.8.8/v1"
		}, []string{"base_url"}},
		{"compatible on a private address", func(p *providerCreate) {
			p.Kind, p.BaseURL = kindOpenAICompatible, "https://10.0.0.1/v1"
		}, []string{"base_url"}},
		{"compatible on metadata", func(p *providerCreate) {
			p.Kind, p.BaseURL = kindOpenAICompatible, "https://169.254.169.254/latest"
		}, []string{"base_url"}},
		{"loopback on a port that is not allow-listed", func(p *providerCreate) {
			p.Kind, p.BaseURL = kindOpenAICompatible, "http://127.0.0.1:8444/v1"
		}, []string{"base_url"}},
	}
	for _, tt := range tests {
		t.Run(tt.name, func(t *testing.T) {
			in := valid()
			tt.edit(&in)
			_, err := f.s.createProvider(f.ctx, alice, in)
			wantFields(t, err, tt.fields...)
		})
	}
	for raw, want := range map[string]string{
		"https://10.0.0.1/v1":    "Use a public https:// address; local or private network addresses can't be used.",
		"http://8.8.8.8/v1":      "must use https",
		"https://u:p@8.8.8.8/v1": "must not contain user information",
	} {
		in := valid()
		in.Kind, in.BaseURL = kindOpenAICompatible, raw
		_, err := f.s.createProvider(f.ctx, alice, in)
		if v := (*validationError)(nil); !errors.As(err, &v) || v.Fields["base_url"] != want {
			t.Errorf("base_url %q: err = %v, want field message %q", raw, err, want)
		}
	}
	var n int
	if err := f.pool.QueryRow(f.ctx, `SELECT count(*) FROM providers`).Scan(&n); err != nil || n != 0 {
		t.Fatalf("%d providers stored after rejected creates (%v)", n, err)
	}

	accepted := map[string]string{
		"http://127.0.0.1:8443/v1/": "http://127.0.0.1:8443/v1",
		"https://8.8.8.8/v1":        "https://8.8.8.8/v1",
	}
	for raw, want := range accepted {
		in := valid()
		in.Kind, in.BaseURL = kindOpenAICompatible, raw
		p, err := f.s.createProvider(f.ctx, alice, in)
		if err != nil || p.BaseURL != want {
			t.Errorf("base_url %q: got %q, %v; want %q", raw, p.BaseURL, err, want)
		}
	}

	in := valid()
	in.DisplayName, in.Models = " a ", []string{" gpt-4o "}
	if p, err := f.s.createProvider(f.ctx, alice, in); err != nil || p.DisplayName != " a " || p.Models[0] != " gpt-4o " {
		t.Fatalf("name and model with edge spaces = %+v, %v", p, err)
	}

	in = valid()
	in.Visibility, in.VisibleGroupIDs = visibilityGroups, []string{mine, mine}
	p, err := f.s.createProvider(f.ctx, alice, in)
	if err != nil || fmt.Sprint(p.VisibleGroupIDs) != fmt.Sprint([]string{mine}) {
		t.Fatalf("groups visibility = %+v, %v", p, err)
	}
}

func TestUpdateProviderRules(t *testing.T) {
	f := newFixture(t)
	alice, bob := f.user("alice"), f.user("bob")
	f.befriend(alice, bob)
	g := f.group("g", alice)
	p := f.provider(alice, visibilityFriends)

	active := f.share(alice, p.ID, toUser(bob), approvalAuto, f.terms("model-b"))
	_, err := f.s.updateProvider(f.ctx, alice, p.ID, providerUpdate{Models: []string{"model-a"}})
	wantErr(t, err, errConflict)

	if _, err := f.s.changeShareState(f.ctx, alice, active.ID, actionRevoke); err != nil {
		t.Fatal(err)
	}
	if _, err := f.s.updateProvider(f.ctx, alice, p.ID, providerUpdate{Models: []string{"model-a"}}); err != nil {
		t.Fatalf("removing a model only revoked shares use: %v", err)
	}

	groups := visibilityGroups
	_, err = f.s.updateProvider(f.ctx, alice, p.ID, providerUpdate{Visibility: &groups})
	wantFields(t, err, "visible_group_ids")
	up, err := f.s.updateProvider(f.ctx, alice, p.ID, providerUpdate{Visibility: &groups, VisibleGroupIDs: []string{g}})
	if err != nil || len(up.VisibleGroupIDs) != 1 {
		t.Fatalf("to groups = %+v, %v", up, err)
	}
	name := "kept groups"
	if up, err = f.s.updateProvider(f.ctx, alice, p.ID, providerUpdate{DisplayName: &name}); err != nil || len(up.VisibleGroupIDs) != 1 {
		t.Fatalf("unrelated update dropped groups: %+v, %v", up, err)
	}
	blank := "   "
	_, err = f.s.updateProvider(f.ctx, alice, p.ID, providerUpdate{DisplayName: &blank})
	wantFields(t, err, "display_name")
	if got, err := f.s.getProvider(f.ctx, alice, p.ID); err != nil || got.DisplayName != name {
		t.Fatalf("after blank rename = %+v, %v; want %q kept", got, err, name)
	}
	for _, models := range [][]string{{"   "}, {"gpt-4o", "\t"}} {
		_, err = f.s.updateProvider(f.ctx, alice, p.ID, providerUpdate{Models: models})
		wantFields(t, err, "models")
	}
	private := visibilityPrivate
	if up, err = f.s.updateProvider(f.ctx, alice, p.ID, providerUpdate{Visibility: &private}); err != nil || len(up.VisibleGroupIDs) != 0 {
		t.Fatalf("to private = %+v, %v", up, err)
	}
}
