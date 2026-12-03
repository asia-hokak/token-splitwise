package resource

import (
	"bytes"
	"errors"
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
		if _, err := NewSealer(bytes.Repeat([]byte{0x42}, n)); !errors.Is(err, ErrCredentialKey) {
			t.Errorf("key length %d: err = %v, want ErrCredentialKey", n, err)
		}
	}
	if _, err := NewSealer(nil); !errors.Is(err, ErrCredentialKey) {
		t.Errorf("nil key: err = %v, want ErrCredentialKey", err)
	}
}

func TestSealOpenRoundTrip(t *testing.T) {
	s := newTestSealer(t)
	for _, plaintext := range [][]byte{testCredential, {}, bytes.Repeat([]byte("k"), 4096)} {
		ct, nonce, version, err := s.Seal(testProviderID, plaintext)
		if err != nil {
			t.Fatalf("Seal: %v", err)
		}
		if version != 1 || len(nonce) != 12 || len(ct) == 0 {
			t.Fatalf("Seal: version %d, nonce %d bytes, ciphertext %d bytes", version, len(nonce), len(ct))
		}
		if len(plaintext) > 0 && bytes.Contains(ct, plaintext) {
			t.Fatal("ciphertext contains the plaintext")
		}
		got, err := s.Open(testProviderID, ct, nonce, version)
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
	ct, nonce, version, err := s.Seal(testProviderID, testCredential)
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
			got, err := tt.sealer.Open(tt.providerID, tt.ct, tt.nonce, tt.version)
			if !errors.Is(err, ErrCredentialSeal) || got != nil {
				t.Fatalf("Open = %q, %v; want nil, ErrCredentialSeal", got, err)
			}
			if bytes.Contains([]byte(err.Error()), testCredential) {
				t.Fatal("error message contains the plaintext")
			}
		})
	}
}

func TestSealRejectsEmptyProviderID(t *testing.T) {
	if _, _, _, err := newTestSealer(t).Seal("", testCredential); !errors.Is(err, ErrCredentialSeal) {
		t.Fatalf("err = %v, want ErrCredentialSeal", err)
	}
}

func TestSealUsesFreshNonces(t *testing.T) {
	s := newTestSealer(t)
	const n = 10000
	nonces := make(map[string]struct{}, n)
	ciphertexts := make(map[string]struct{}, n)
	for range n {
		ct, nonce, _, err := s.Seal(testProviderID, testCredential)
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
