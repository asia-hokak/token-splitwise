package auth

import (
	"context"
	"crypto/rand"
	"crypto/subtle"
	"encoding/base64"
	"errors"
	"fmt"
	"strings"
	"sync"
	"time"
	"unicode/utf8"

	"github.com/jackc/pgx/v5"
	"golang.org/x/crypto/argon2"

	"github.com/asia-hokak/token-splitwise/server/internal/storage"
)

// RFC 9106 section 4, second recommended option; also meets the OWASP minimums.
const (
	argonTime      = 3
	argonMemoryKiB = 64 * 1024
	argonThreads   = 4
	argonKeyLen    = 32
	argonSaltLen   = 16

	// Caps memory held by password hashing at 4 * 64 MiB.
	maxConcurrentKDF = 4
)

// Under a flood a prompt 429 beats a queue that holds every real login until its client
// gives up. The contract has no 503 for login or register; 429 with Retry-After fits both.
var kdfWait = 2 * time.Second

var errKDFBusy = errors.New("auth: no password hashing slot free")

func hashPassword(password string) (string, error) {
	salt := make([]byte, argonSaltLen)
	if _, err := rand.Read(salt); err != nil {
		return "", fmt.Errorf("auth: salt: %w", err)
	}
	key := argon2.IDKey([]byte(password), salt, argonTime, argonMemoryKiB, argonThreads, argonKeyLen)
	b64 := base64.RawStdEncoding
	return fmt.Sprintf("$argon2id$v=%d$m=%d,t=%d,p=%d$%s$%s",
		argon2.Version, argonMemoryKiB, argonTime, argonThreads,
		b64.EncodeToString(salt), b64.EncodeToString(key)), nil
}

var errBadHash = errors.New("auth: unparseable password hash")

func verifyPassword(encoded, password string) bool {
	iterations, memory, threads, salt, want, err := parseHash(encoded)
	if err != nil {
		return false
	}
	got := argon2.IDKey([]byte(password), salt, iterations, memory, threads, uint32(len(want)))
	return subtle.ConstantTimeCompare(got, want) == 1
}

func parseHash(encoded string) (iterations, memory uint32, threads uint8, salt, key []byte, err error) {
	parts := strings.Split(encoded, "$")
	if len(parts) != 6 || parts[0] != "" || parts[1] != "argon2id" || parts[2] != fmt.Sprintf("v=%d", argon2.Version) {
		return 0, 0, 0, nil, nil, errBadHash
	}
	var t, m, p uint64
	if n, scanErr := fmt.Sscanf(parts[3], "m=%d,t=%d,p=%d", &m, &t, &p); scanErr != nil || n != 3 ||
		parts[3] != fmt.Sprintf("m=%d,t=%d,p=%d", m, t, p) {
		return 0, 0, 0, nil, nil, errBadHash
	}
	// Bounds keep a corrupted row from turning one login into a huge allocation.
	if t < 1 || t > 16 || p < 1 || p > 16 || m < 8*p || m > 1<<20 {
		return 0, 0, 0, nil, nil, errBadHash
	}
	b64 := base64.RawStdEncoding
	salt, err1 := b64.DecodeString(parts[4])
	key, err2 := b64.DecodeString(parts[5])
	if err1 != nil || err2 != nil || len(salt) < 8 || len(key) < 16 || len(key) > 64 {
		return 0, 0, 0, nil, nil, errBadHash
	}
	return uint32(t), uint32(m), uint8(p), salt, key, nil
}

// An unknown handle is verified against dummyHash so it costs the same as a wrong password.
var dummyHash = sync.OnceValue(func() string {
	h, err := hashPassword(rand.Text())
	if err != nil {
		panic(err)
	}
	return h
})

// kdfIP queues one client IP's hashes, so that IP holds at most one global slot.
type kdfIP struct {
	turn chan struct{} // capacity 1
	refs int           // holders and waiters; the entry is deleted at 0
}

// clientIP is api.ClientIP of the request. One kdfWait covers both the wait for this IP's
// turn and the wait for a global slot.
func (s *Service) acquireKDF(ctx context.Context, clientIP string) error {
	s.kdfMu.Lock()
	ip := s.kdfByIP[clientIP]
	if ip == nil {
		ip = &kdfIP{turn: make(chan struct{}, 1)}
		s.kdfByIP[clientIP] = ip
	}
	ip.refs++
	s.kdfMu.Unlock()

	wait := time.NewTimer(kdfWait)
	defer wait.Stop()
	var err error
	select {
	case ip.turn <- struct{}{}:
	case <-wait.C:
		err = errKDFBusy
	case <-ctx.Done():
		err = ctx.Err()
	}
	if err != nil {
		s.leaveKDF(clientIP, false)
		return err
	}
	select {
	case s.kdfSlots <- struct{}{}:
		return nil
	case <-wait.C:
		err = errKDFBusy
	case <-ctx.Done():
		err = ctx.Err()
	}
	s.leaveKDF(clientIP, true)
	return err
}

func (s *Service) releaseKDF(clientIP string) {
	<-s.kdfSlots
	s.leaveKDF(clientIP, true)
}

func (s *Service) leaveKDF(clientIP string, hadTurn bool) {
	s.kdfMu.Lock()
	defer s.kdfMu.Unlock()
	ip := s.kdfByIP[clientIP]
	if hadTurn {
		<-ip.turn
	}
	ip.refs--
	if ip.refs == 0 {
		delete(s.kdfByIP, clientIP)
	}
}

func (s *Service) hashPassword(ctx context.Context, clientIP, password string) (string, error) {
	if err := s.acquireKDF(ctx, clientIP); err != nil {
		return "", err
	}
	defer s.releaseKDF(clientIP)
	return hashPassword(password)
}

func (s *Service) verifyPassword(ctx context.Context, clientIP, encoded, password string) (bool, error) {
	if err := s.acquireKDF(ctx, clientIP); err != nil {
		return false, err
	}
	defer s.releaseKDF(clientIP)
	return verifyPassword(encoded, password), nil
}

func checkNewPassword(field, password string) error {
	if n := utf8.RuneCountInString(password); n < 12 || n > 256 {
		return invalid(field, "must be 12-256 characters")
	}
	return nil
}

// changePassword keeps sessionID and revokes the user's other sessions. A wrong current
// password is a validation error, never errUnauthenticated: the session itself is valid.
func (s *Service) changePassword(ctx context.Context, clientIP, userID, sessionID, current, next string) error {
	if n := utf8.RuneCountInString(current); n < 1 || n > 256 {
		return invalid("current_password", "must be 1-256 characters")
	}
	if err := checkNewPassword("new_password", next); err != nil {
		return err
	}
	var hash string
	err := s.pool.QueryRow(ctx, `SELECT password_hash FROM users WHERE id = $1`, userID).Scan(&hash)
	if errors.Is(err, pgx.ErrNoRows) {
		return errUnauthenticated
	}
	if err != nil {
		return fmt.Errorf("auth: find user: %w", err)
	}
	wrong := invalid("current_password", "is incorrect")
	ok, err := s.verifyPassword(ctx, clientIP, hash, current)
	if err != nil {
		return err
	}
	if !ok {
		return wrong
	}
	newHash, err := s.hashPassword(ctx, clientIP, next)
	if err != nil {
		return err
	}
	var revoked []string
	err = storage.WithTx(ctx, s.pool, func(tx pgx.Tx) error {
		// Matching the verified hash means a concurrent change cannot be silently overwritten.
		tag, err := tx.Exec(ctx, `UPDATE users SET password_hash = $3 WHERE id = $1 AND password_hash = $2`,
			userID, hash, newHash)
		if err != nil {
			return fmt.Errorf("auth: update password: %w", err)
		}
		if tag.RowsAffected() == 0 {
			return wrong
		}
		if revoked, err = revokeSessions(ctx, tx, userID, sessionID); err != nil {
			return err
		}
		return storage.InsertNotification(ctx, tx, storage.Notification{
			UserID: userID,
			Kind:   "password_changed",
			Title:  "Your password was changed",
			Body:   "All your other sessions were signed out. If this wasn't you, contact your server's admin.",
		})
	})
	if err != nil {
		return err
	}
	s.sessionsRevoked(userID, revoked)
	return nil
}
