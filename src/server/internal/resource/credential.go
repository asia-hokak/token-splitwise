// Package resource owns providers, shares and share requests, and the security
// primitives they need: upstream credential encryption and the SSRF guard for
// user-supplied upstream base URLs.
package resource

import (
	"context"
	"crypto/aes"
	"crypto/cipher"
	"crypto/rand"
	"errors"
	"fmt"
	"log/slog"

	"github.com/jackc/pgx/v5"
)

// credentialKeyVersion is the version stored with every sealed credential. A key
// rotation adds a second key under a new version; Sealer.open dispatches on it.
const credentialKeyVersion = 1

var (
	// errCredentialKey means the encryption key is not exactly 32 bytes.
	errCredentialKey = errors.New("resource: credential encryption key must be 32 bytes")
	// errCredentialSeal means a credential could not be encrypted or decrypted:
	// wrong provider id, tampered ciphertext or nonce, or an unknown key version.
	// It deliberately carries no detail; it never contains key, plaintext or ciphertext.
	errCredentialSeal = errors.New("resource: credential cannot be sealed or opened")
)

// Sealer encrypts upstream provider credentials with AES-256-GCM.
//
// The provider id is the additional authenticated data, so a ciphertext copied
// into another provider row fails to open. Provider ids default to uuidv7() in
// the database, so the caller must know the id before sealing: generate it inside
// the insert transaction (SELECT uuidv7()) and insert the row with that explicit
// id and the sealed credential in one statement. That avoids ever writing a
// placeholder into the NOT NULL credential columns. The AAD is compared byte for
// byte, so always pass the canonical lowercase uuid string (as pgx returns it).
//
// A Sealer is safe for concurrent use.
type Sealer struct {
	aead cipher.AEAD
}

// NewSealer returns a Sealer for the 32-byte key from TS_CREDENTIAL_ENCRYPTION_KEY.
func NewSealer(key []byte) (*Sealer, error) {
	if len(key) != 32 {
		return nil, errCredentialKey
	}
	block, err := aes.NewCipher(key) // copies the key into its own schedule
	if err != nil {
		return nil, errCredentialKey
	}
	aead, err := cipher.NewGCM(block)
	if err != nil {
		return nil, errCredentialSeal
	}
	return &Sealer{aead: aead}, nil
}

// seal encrypts plaintext for providerID with a fresh random 12-byte nonce.
// It returns the values stored in credential_ciphertext, credential_nonce and
// credential_key_version.
func (s *Sealer) seal(providerID string, plaintext []byte) (ciphertext, nonce []byte, keyVersion int, err error) {
	if providerID == "" {
		return nil, nil, 0, errCredentialSeal
	}
	nonce = make([]byte, s.aead.NonceSize())
	if _, err := rand.Read(nonce); err != nil {
		return nil, nil, 0, errCredentialSeal
	}
	ciphertext = s.aead.Seal(nil, nonce, plaintext, []byte(providerID))
	return ciphertext, nonce, credentialKeyVersion, nil
}

// open decrypts a credential sealed for providerID. Every failure returns
// errCredentialSeal. The result is a secret: never log or persist it.
func (s *Sealer) open(providerID string, ciphertext, nonce []byte, keyVersion int) ([]byte, error) {
	// cipher.AEAD.Open panics on a wrong nonce length, so check it first.
	if keyVersion != credentialKeyVersion || providerID == "" || len(nonce) != s.aead.NonceSize() {
		return nil, errCredentialSeal
	}
	plaintext, err := s.aead.Open(nil, nonce, ciphertext, []byte(providerID))
	if err != nil {
		return nil, errCredentialSeal
	}
	return plaintext, nil
}

// openCredential is Sealer.open for admission. Failure means the stored credential is unusable with the
// current key, typically after a restore under another TS_CREDENTIAL_ENCRYPTION_KEY.
func (s *Service) openCredential(ctx context.Context, providerID string, c credentialRow) ([]byte, error) {
	plaintext, err := s.sealer.open(providerID, c.ciphertext, c.nonce, c.version)
	if err != nil {
		if s.markUnreadable(providerID) {
			slog.ErrorContext(ctx, "resource: provider credential cannot be decrypted with the current key",
				"provider_id", providerID, "key_version", c.version)
		}
		return nil, ErrCredentialUnavailable
	}
	s.forgetUnreadable(providerID) // a re-seal can race a failed admission that read the old row
	return plaintext, nil
}

// CheckCredentials opens every stored credential once, so unusable ones show as unset before
// anyone tries to use them.
func (s *Service) CheckCredentials(ctx context.Context) error {
	rows, err := s.pool.Query(ctx, `SELECT id::text, credential_ciphertext, credential_nonce, credential_key_version
		FROM providers WHERE deleted_at IS NULL`)
	if err != nil {
		return fmt.Errorf("resource: check credentials: %w", err)
	}
	var (
		id     string
		c      credentialRow
		failed []string
	)
	_, err = pgx.ForEachRow(rows, []any{&id, &c.ciphertext, &c.nonce, &c.version}, func() error {
		plaintext, err := s.sealer.open(id, c.ciphertext, c.nonce, c.version)
		if err != nil {
			s.markUnreadable(id)
			failed = append(failed, id)
		}
		clear(plaintext)
		return nil
	})
	if err != nil {
		return fmt.Errorf("resource: check credentials: %w", err)
	}
	if len(failed) > 0 {
		slog.ErrorContext(ctx, fmt.Sprintf("%d provider credentials cannot be decrypted with TS_CREDENTIAL_ENCRYPTION_KEY (wrong key after a restore?)",
			len(failed)), "provider_ids", failed)
	}
	return nil
}

// markUnreadable reports whether id was newly added.
func (s *Service) markUnreadable(id string) bool {
	s.unreadableMu.Lock()
	defer s.unreadableMu.Unlock()
	if s.unreadable[id] {
		return false
	}
	s.unreadable[id] = true
	return true
}

func (s *Service) forgetUnreadable(id string) {
	s.unreadableMu.Lock()
	defer s.unreadableMu.Unlock()
	delete(s.unreadable, id)
}

func (s *Service) isUnreadable(id string) bool {
	s.unreadableMu.Lock()
	defer s.unreadableMu.Unlock()
	return s.unreadable[id]
}
