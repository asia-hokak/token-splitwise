package resource

import (
	"fmt"
	"strings"
	"testing"
)

func TestProviderLifecycle(t *testing.T) {
	f := newFixture(t)
	alice, bob := f.user("alice"), f.user("bob")

	p, err := f.s.CreateProvider(f.ctx, alice, ProviderCreate{
		Kind: KindAnthropic, DisplayName: "Claude", BaseURL: "https://ignored.example.com",
		Credential: "synthetic-credential-one", Models: []string{"model-b", "model-a"}, Visibility: VisibilityFriends,
	})
	if err != nil {
		t.Fatal(err)
	}
	if p.OwnerID != alice || p.BaseURL != "" || !p.CredentialSet || p.Visibility != VisibilityFriends ||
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

	second := f.provider(alice, VisibilityPrivate)
	page, err := f.s.ListProviders(f.ctx, alice, 1, "")
	if err != nil || len(page) != 2 || page[0].ID != second.ID {
		t.Fatalf("first page = %v, %v; want [second, extra]", page, err)
	}
	page, err = f.s.ListProviders(f.ctx, alice, 1, page[0].ID)
	if err != nil || len(page) != 1 || page[0].ID != p.ID {
		t.Fatalf("second page = %v, %v", page, err)
	}

	newName, newCred := "Renamed", "synthetic-credential-two"
	up, err := f.s.UpdateProvider(f.ctx, alice, p.ID, ProviderUpdate{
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
	if got, err := f.s.sealer.Open(p.ID, ct, nonce, version); err != nil || string(got) != newCred {
		t.Fatalf("open with own id = %q, %v", got, err)
	}
	if _, err := f.s.sealer.Open(second.ID, ct, nonce, version); err == nil {
		t.Fatal("ciphertext opened under another provider's id")
	}

	for name, err := range map[string]error{
		"get": func() error { _, err := f.s.GetProvider(f.ctx, bob, p.ID); return err }(),
		"update": func() error {
			_, err := f.s.UpdateProvider(f.ctx, bob, p.ID, ProviderUpdate{DisplayName: &newName})
			return err
		}(),
		"delete": f.s.DeleteProvider(f.ctx, bob, p.ID),
		"bad id": func() error { _, err := f.s.GetProvider(f.ctx, alice, "not-a-uuid"); return err }(),
	} {
		t.Run("other user "+name, func(t *testing.T) { wantErr(t, err, ErrNotFound) })
	}

	if err := f.s.DeleteProvider(f.ctx, alice, p.ID); err != nil {
		t.Fatal(err)
	}
	_, err = f.s.GetProvider(f.ctx, alice, p.ID)
	wantErr(t, err, ErrNotFound)
	wantErr(t, f.s.DeleteProvider(f.ctx, alice, p.ID), ErrNotFound)
	if page, _ := f.s.ListProviders(f.ctx, alice, 50, ""); len(page) != 1 || page[0].ID != second.ID {
		t.Fatalf("list after delete = %v", page)
	}
}

func TestCreateProviderValidation(t *testing.T) {
	f := newFixture(t)
	alice, bob := f.user("alice"), f.user("bob")
	mine, theirs := f.group("mine", alice), f.group("theirs", bob)

	valid := func() ProviderCreate {
		return ProviderCreate{Kind: KindOpenAI, DisplayName: "GPT", Credential: "synthetic",
			Models: []string{"m"}, Visibility: VisibilityPrivate}
	}
	many := make([]string, 101)
	for i := range many {
		many[i] = fmt.Sprint("m", i)
	}
	tests := []struct {
		name   string
		edit   func(*ProviderCreate)
		fields []string
	}{
		{"unknown kind", func(p *ProviderCreate) { p.Kind = "azure" }, []string{"kind"}},
		{"empty display name", func(p *ProviderCreate) { p.DisplayName = "" }, []string{"display_name"}},
		{"long display name", func(p *ProviderCreate) { p.DisplayName = strings.Repeat("x", 65) }, []string{"display_name"}},
		{"empty credential", func(p *ProviderCreate) { p.Credential = "" }, []string{"credential"}},
		{"long credential", func(p *ProviderCreate) { p.Credential = strings.Repeat("x", 4097) }, []string{"credential"}},
		{"no models", func(p *ProviderCreate) { p.Models = nil }, []string{"models"}},
		{"duplicate models", func(p *ProviderCreate) { p.Models = []string{"m", "m"} }, []string{"models"}},
		{"empty model", func(p *ProviderCreate) { p.Models = []string{""} }, []string{"models"}},
		{"long model", func(p *ProviderCreate) { p.Models = []string{strings.Repeat("m", 201)} }, []string{"models"}},
		{"101 models", func(p *ProviderCreate) { p.Models = many }, []string{"models"}},
		{"unknown visibility", func(p *ProviderCreate) { p.Visibility = "public" }, []string{"visibility"}},
		{"groups on friends visibility", func(p *ProviderCreate) {
			p.Visibility, p.VisibleGroupIDs = VisibilityFriends, []string{mine}
		}, []string{"visible_group_ids"}},
		{"groups visibility without groups", func(p *ProviderCreate) { p.Visibility = VisibilityGroups }, []string{"visible_group_ids"}},
		{"malformed group id", func(p *ProviderCreate) {
			p.Visibility, p.VisibleGroupIDs = VisibilityGroups, []string{"x"}
		}, []string{"visible_group_ids"}},
		{"group you are not in", func(p *ProviderCreate) {
			p.Visibility, p.VisibleGroupIDs = VisibilityGroups, []string{mine, theirs}
		}, []string{"visible_group_ids"}},
		{"compatible without base_url", func(p *ProviderCreate) { p.Kind = KindOpenAICompatible }, []string{"base_url"}},
		{"compatible over http", func(p *ProviderCreate) {
			p.Kind, p.BaseURL = KindOpenAICompatible, "http://8.8.8.8/v1"
		}, []string{"base_url"}},
		{"compatible on a private address", func(p *ProviderCreate) {
			p.Kind, p.BaseURL = KindOpenAICompatible, "https://10.0.0.1/v1"
		}, []string{"base_url"}},
		{"compatible on metadata", func(p *ProviderCreate) {
			p.Kind, p.BaseURL = KindOpenAICompatible, "https://169.254.169.254/latest"
		}, []string{"base_url"}},
		{"loopback on a port that is not allow-listed", func(p *ProviderCreate) {
			p.Kind, p.BaseURL = KindOpenAICompatible, "http://127.0.0.1:8444/v1"
		}, []string{"base_url"}},
	}
	for _, tt := range tests {
		t.Run(tt.name, func(t *testing.T) {
			in := valid()
			tt.edit(&in)
			_, err := f.s.CreateProvider(f.ctx, alice, in)
			wantFields(t, err, tt.fields...)
		})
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
		in.Kind, in.BaseURL = KindOpenAICompatible, raw
		p, err := f.s.CreateProvider(f.ctx, alice, in)
		if err != nil || p.BaseURL != want {
			t.Errorf("base_url %q: got %q, %v; want %q", raw, p.BaseURL, err, want)
		}
	}

	in := valid()
	in.Visibility, in.VisibleGroupIDs = VisibilityGroups, []string{mine, mine}
	p, err := f.s.CreateProvider(f.ctx, alice, in)
	if err != nil || fmt.Sprint(p.VisibleGroupIDs) != fmt.Sprint([]string{mine}) {
		t.Fatalf("groups visibility = %+v, %v", p, err)
	}
}

func TestUpdateProviderRules(t *testing.T) {
	f := newFixture(t)
	alice, bob := f.user("alice"), f.user("bob")
	f.befriend(alice, bob)
	g := f.group("g", alice)
	p := f.provider(alice, VisibilityFriends)

	active := f.share(alice, p.ID, toUser(bob), ApprovalAuto, f.terms("model-b"))
	_, err := f.s.UpdateProvider(f.ctx, alice, p.ID, ProviderUpdate{Models: []string{"model-a"}})
	wantErr(t, err, ErrConflict)

	if _, err := f.s.ChangeShareState(f.ctx, alice, active.ID, ActionRevoke); err != nil {
		t.Fatal(err)
	}
	if _, err := f.s.UpdateProvider(f.ctx, alice, p.ID, ProviderUpdate{Models: []string{"model-a"}}); err != nil {
		t.Fatalf("removing a model only revoked shares use: %v", err)
	}

	groups := VisibilityGroups
	_, err = f.s.UpdateProvider(f.ctx, alice, p.ID, ProviderUpdate{Visibility: &groups})
	wantFields(t, err, "visible_group_ids")
	up, err := f.s.UpdateProvider(f.ctx, alice, p.ID, ProviderUpdate{Visibility: &groups, VisibleGroupIDs: []string{g}})
	if err != nil || len(up.VisibleGroupIDs) != 1 {
		t.Fatalf("to groups = %+v, %v", up, err)
	}
	name := "kept groups"
	if up, err = f.s.UpdateProvider(f.ctx, alice, p.ID, ProviderUpdate{DisplayName: &name}); err != nil || len(up.VisibleGroupIDs) != 1 {
		t.Fatalf("unrelated update dropped groups: %+v, %v", up, err)
	}
	private := VisibilityPrivate
	if up, err = f.s.UpdateProvider(f.ctx, alice, p.ID, ProviderUpdate{Visibility: &private}); err != nil || len(up.VisibleGroupIDs) != 0 {
		t.Fatalf("to private = %+v, %v", up, err)
	}
}
