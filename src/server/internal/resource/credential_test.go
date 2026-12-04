package resource

import (
	"bytes"
	"errors"
	"log/slog"
	"strings"
	"testing"
)

// Synthetic test values only.
var (
	testKey        = bytes.Repeat([]byte{0x42}, 32)
	testProviderID = "0190f1c2-0000-7000-8000-000000000001"
	testCredential = []byte("synthetic-upstream-credential")
)

func newTestSealer(t *testing.T) *Sealer {
	t.Helper()
	s, err := NewSealer(testKey)
	if err != nil {
		t.Fatalf("NewSealer: %v", err)
	}
	return s
}

func TestNewSealerRejectsBadKeyLength(t *testing.T) {
	for _, n := range []int{0, 1, 16, 24, 31, 33, 64} {
		if _, err := NewSealer(bytes.Repeat([]byte{0x42}, n)); !errors.Is(err, errCredentialKey) {
			t.Errorf("key length %d: err = %v, want ErrCredentialKey", n, err)
		}
	}
	if _, err := NewSealer(nil); !errors.Is(err, errCredentialKey) {
		t.Errorf("nil key: err = %v, want ErrCredentialKey", err)
	}
}

func TestSealOpenRoundTrip(t *testing.T) {
	s := newTestSealer(t)
	for _, plaintext := range [][]byte{testCredential, {}, bytes.Repeat([]byte("k"), 4096)} {
		ct, nonce, version, err := s.seal(testProviderID, plaintext)
		if err != nil {
			t.Fatalf("Seal: %v", err)
		}
		if version != 1 || len(nonce) != 12 || len(ct) == 0 {
			t.Fatalf("Seal: version %d, nonce %d bytes, ciphertext %d bytes", version, len(nonce), len(ct))
		}
		if len(plaintext) > 0 && bytes.Contains(ct, plaintext) {
			t.Fatal("ciphertext contains the plaintext")
		}
		got, err := s.open(testProviderID, ct, nonce, version)
		if err != nil {
			t.Fatalf("Open: %v", err)
		}
		if !bytes.Equal(got, plaintext) {
			t.Fatalf("Open = %q, want %q", got, plaintext)
		}
	}
}

func TestOpenRejects(t *testing.T) {
	s := newTestSealer(t)
	ct, nonce, version, err := s.seal(testProviderID, testCredential)
	if err != nil {
		t.Fatalf("Seal: %v", err)
	}
	flip := func(b []byte, i int) []byte {
		c := bytes.Clone(b)
		c[i] ^= 0x01
		return c
	}
	other, err := NewSealer(bytes.Repeat([]byte{0x24}, 32))
	if err != nil {
		t.Fatal(err)
	}

	tests := []struct {
		name       string
		sealer     *Sealer
		providerID string
		ct, nonce  []byte
		version    int
	}{
		{"other provider id", s, "0190f1c2-0000-7000-8000-000000000002", ct, nonce, version},
		{"uppercase provider id", s, "0190F1C2-0000-7000-8000-000000000001", ct, nonce, version},
		{"empty provider id", s, "", ct, nonce, version},
		{"tampered first ciphertext byte", s, testProviderID, flip(ct, 0), nonce, version},
		{"tampered tag", s, testProviderID, flip(ct, len(ct)-1), nonce, version},
		{"truncated ciphertext", s, testProviderID, ct[:len(ct)-1], nonce, version},
		{"empty ciphertext", s, testProviderID, nil, nonce, version},
		{"tampered nonce", s, testProviderID, ct, flip(nonce, 0), version},
		{"short nonce", s, testProviderID, ct, nonce[:11], version},
		{"nil nonce", s, testProviderID, ct, nil, version},
		{"unknown key version 2", s, testProviderID, ct, nonce, 2},
		{"key version 0", s, testProviderID, ct, nonce, 0},
		{"different key", other, testProviderID, ct, nonce, version},
	}
	for _, tt := range tests {
		t.Run(tt.name, func(t *testing.T) {
			got, err := tt.sealer.open(tt.providerID, tt.ct, tt.nonce, tt.version)
			if !errors.Is(err, errCredentialSeal) || got != nil {
				t.Fatalf("Open = %q, %v; want nil, ErrCredentialSeal", got, err)
			}
			if bytes.Contains([]byte(err.Error()), testCredential) {
				t.Fatal("error message contains the plaintext")
			}
		})
	}
}

func TestSealRejectsEmptyProviderID(t *testing.T) {
	if _, _, _, err := newTestSealer(t).seal("", testCredential); !errors.Is(err, errCredentialSeal) {
		t.Fatalf("err = %v, want ErrCredentialSeal", err)
	}
}

func TestSealUsesFreshNonces(t *testing.T) {
	s := newTestSealer(t)
	const n = 10000
	nonces := make(map[string]struct{}, n)
	ciphertexts := make(map[string]struct{}, n)
	for range n {
		ct, nonce, _, err := s.seal(testProviderID, testCredential)
		if err != nil {
			t.Fatalf("Seal: %v", err)
		}
		nonces[string(nonce)] = struct{}{}
		ciphertexts[string(ct)] = struct{}{}
	}
	if len(nonces) != n || len(ciphertexts) != n {
		t.Fatalf("%d unique nonces and %d unique ciphertexts over %d seals", len(nonces), len(ciphertexts), n)
	}
}

func captureLogs(t *testing.T) *bytes.Buffer {
	t.Helper()
	var logs bytes.Buffer
	old := slog.Default()
	t.Cleanup(func() { slog.SetDefault(old) })
	slog.SetDefault(slog.New(slog.NewJSONHandler(&logs, nil)))
	return &logs
}

func otherKeySealer(t *testing.T) *Sealer {
	t.Helper()
	s, err := NewSealer(bytes.Repeat([]byte{0x24}, 32))
	if err != nil {
		t.Fatal(err)
	}
	return s
}

func TestOpenCredentialFailureIsUnavailable(t *testing.T) {
	logs := captureLogs(t)
	s := &Service{sealer: newTestSealer(t), unreadable: map[string]bool{}}
	var c credentialRow
	var err error
	if c.ciphertext, c.nonce, c.version, err = otherKeySealer(t).seal(testProviderID, testCredential); err != nil {
		t.Fatal(err)
	}
	for range 2 {
		got, _, err := s.openCredential(t.Context(), testProviderID, c)
		if !errors.Is(err, ErrCredentialUnavailable) || got != nil {
			t.Fatalf("openCredential = %q, %v; want nil, ErrCredentialUnavailable", got, err)
		}
	}
	if !s.isUnreadable(testProviderID) {
		t.Fatal("provider not marked unreadable")
	}
	if n := strings.Count(logs.String(), `"level":"ERROR"`); n != 1 || !strings.Contains(logs.String(), testProviderID) ||
		bytes.Contains(logs.Bytes(), testCredential) || bytes.Contains(logs.Bytes(), c.ciphertext) {
		t.Fatalf("want one ERROR naming only the provider, got %d: %s", n, logs)
	}

	if c.ciphertext, c.nonce, c.version, err = s.sealer.seal(testProviderID, testCredential); err != nil {
		t.Fatal(err)
	}
	if got, _, err := s.openCredential(t.Context(), testProviderID, c); err != nil || !bytes.Equal(got, testCredential) {
		t.Fatalf("openCredential = %q, %v", got, err)
	}
	if s.isUnreadable(testProviderID) {
		t.Fatal("an opened credential is still marked unreadable")
	}
}

// restored is the same database served under another key, as after a restore with the wrong key.
func TestCredentialsUnderAnotherKey(t *testing.T) {
	f := newFixture(t)
	alice, bob := f.user("alice"), f.user("bob")
	f.befriend(alice, bob)
	shared, own, gone := f.provider(alice, visibilityFriends), f.provider(alice, visibilityPrivate), f.provider(alice, visibilityPrivate)
	if err := f.s.deleteProvider(f.ctx, alice, gone.ID); err != nil {
		t.Fatal(err)
	}
	terms := f.terms()
	terms.USDLimit, terms.RequestLimit = usd("1"), intp(1)
	sh := f.share(alice, shared.ID, toUser(bob), approvalAuto, terms)
	restored := New(f.pool, otherKeySealer(t), f.s.guard)
	restored.now = f.s.now
	logs := captureLogs(t)

	credentialSet := func(s *Service) map[string]bool {
		t.Helper()
		list, err := s.listProviders(f.ctx, alice, 50, "")
		if err != nil {
			t.Fatal(err)
		}
		out := map[string]bool{}
		for _, p := range list {
			out[p.ID] = p.CredentialSet
		}
		return out
	}
	if got := credentialSet(restored); !got[shared.ID] || !got[own.ID] {
		t.Fatalf("listing decrypted: %v", got)
	}

	for _, tc := range []struct{ user, id string }{{bob, sh.ID}, {bob, sh.ID}, {alice, own.ID}} {
		_, err := restored.Admit(f.ctx, tc.user, tc.id, "model-a", priced(100_000_000))
		wantErr(t, err, ErrCredentialUnavailable)
	}
	if reserved, spent, used := f.reservation(sh.ID); reserved != 0 || spent != 0 || used != 0 {
		t.Fatalf("after refused admissions reserved=%d spent=%d used=%d", reserved, spent, used)
	}
	var events int
	if err := f.pool.QueryRow(f.ctx, `SELECT count(*) FROM usage_events`).Scan(&events); err != nil || events != 0 {
		t.Fatalf("usage events %d, %v", events, err)
	}
	if n := strings.Count(logs.String(), `"level":"ERROR"`); n != 2 {
		t.Fatalf("want one ERROR per provider, got %d: %s", n, logs)
	}
	if got := credentialSet(restored); got[shared.ID] || got[own.ID] {
		t.Fatalf("after refused admissions: %v", got)
	}

	logs.Reset()
	checked := New(f.pool, otherKeySealer(t), f.s.guard)
	if err := checked.CheckCredentials(f.ctx); err != nil {
		t.Fatal(err)
	}
	if n := strings.Count(logs.String(), `"level":"ERROR"`); n != 1 ||
		!strings.Contains(logs.String(), "2 provider credentials cannot be decrypted with TS_CREDENTIAL_ENCRYPTION_KEY") {
		t.Fatalf("startup check log: %s", logs)
	}
	if got := credentialSet(checked); got[shared.ID] || got[own.ID] || checked.isUnreadable(gone.ID) {
		t.Fatalf("after the startup check: %v", got)
	}
	if err := f.s.CheckCredentials(f.ctx); err != nil || len(f.s.unreadable) != 0 {
		t.Fatalf("check under the right key: %v, %v", f.s.unreadable, err)
	}

	cred := "synthetic-credential-reentered"
	p, err := checked.updateProvider(f.ctx, alice, shared.ID, providerUpdate{Credential: &cred})
	if err != nil || !p.CredentialSet {
		t.Fatalf("re-entered credential: %+v, %v", p, err)
	}
	if a, err := checked.Admit(f.ctx, bob, sh.ID, "model-a", priced(100_000_000)); err != nil || string(a.Credential) != cred {
		t.Fatalf("admit after re-entry: %v", err)
	}
	if err := checked.deleteProvider(f.ctx, alice, own.ID); err != nil || checked.isUnreadable(own.ID) {
		t.Fatalf("deleted provider still marked: %v", err)
	}
}
