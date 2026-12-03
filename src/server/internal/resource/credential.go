// Package resource owns providers, shares and share requests, with credential sealing and the
// SSRF guard.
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

// credentialKeyVersion is the version stored with every sealed credential; Sealer.open
// rejects any other. A key rotation would add a second key under a new version.
const credentialKeyVersion = 1

var (
	errCredentialKey = errors.New("resource: credential encryption key must be 32 bytes")
	// Deliberately detail-free: never carries key, plaintext or ciphertext.
	errCredentialSeal = errors.New("resource: credential cannot be sealed or opened")
)

// Sealer is AES-256-GCM with the canonical lowercase provider id as AAD, so a ciphertext copied
// to another provider row fails to open. Safe for concurrent use.
type Sealer struct {
	aead cipher.AEAD
}

func NewSealer(key []byte) (*Sealer, error) {
	if len(key) != 32 {
		return nil, errCredentialKey
	}
	block, err := aes.NewCipher(key)
	if err != nil {
		return nil, errCredentialKey
	}
	aead, err := cipher.NewGCM(block)
	if err != nil {
		return nil, errCredentialSeal
	}
	return &Sealer{aead: aead}, nil
}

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

// Every failure returns errCredentialSeal. The result is a secret: never log or persist it.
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
