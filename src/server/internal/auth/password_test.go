package auth

import (
	"context"
	"errors"
	"strings"
	"testing"
	"time"
)

func TestPasswordHashRoundTrip(t *testing.T) {
	h := hashPassword("correct horse battery staple")
	if !strings.HasPrefix(h, "$argon2id$v=19$m=65536,t=3,p=4$") {
		t.Fatalf("unexpected PHC header: %q", h)
	}
	if !verifyPassword(h, "correct horse battery staple") {
		t.Error("right password rejected")
	}
	if verifyPassword(h, "correct horse battery stapl") {
		t.Error("wrong password accepted")
	}
	h2 := hashPassword("correct horse battery staple")
	if h == h2 {
		t.Error("two hashes of one password are equal: salt is not random")
	}
}

func TestVerifyPasswordRejectsUnparseableHash(t *testing.T) {
	good := hashPassword("pw")
	parts := strings.Split(good, "$")
	for name, h := range map[string]string{
		"empty":         "",
		"garbage":       "not a hash",
		"bcrypt":        "$2a$12$abcdefghijklmnopqrstuuABCDEFGHIJKLMNOPQRSTUVWXYZ01234",
		"argon2i":       strings.Replace(good, "argon2id", "argon2i", 1),
		"wrong version": strings.Replace(good, "v=19", "v=16", 1),
		"huge memory":   strings.Replace(good, "m=65536", "m=4294967295", 1),
		"zero time":     strings.Replace(good, "t=3", "t=0", 1),
		"zero threads":  strings.Replace(good, "p=4", "p=0", 1),
		"param junk":    strings.Replace(good, "p=4", "p=4,x=1", 1),
		"bad salt b64":  strings.Join([]string{"", parts[1], parts[2], parts[3], "!!!", parts[5]}, "$"),
		"short key":     strings.Join([]string{"", parts[1], parts[2], parts[3], parts[4], "AAAA"}, "$"),
		"extra field":   good + "$x",
	} {
		t.Run(name, func(t *testing.T) {
			if verifyPassword(h, "pw") {
				t.Errorf("hash %q verified", h)
			}
		})
	}
}

func setKDFWait(t *testing.T, d time.Duration) {
	old := kdfWait
	kdfWait = d
	t.Cleanup(func() { kdfWait = old })
}

func kdfService(slots int) *Service {
	return &Service{kdfSlots: make(chan struct{}, slots), kdfByIP: map[string]*kdfIP{}}
}

func waitKDFRefs(t *testing.T, s *Service, clientIP string, want int) {
	t.Helper()
	deadline := time.Now().Add(10 * time.Second)
	for {
		s.kdfMu.Lock()
		got := 0
		if ip := s.kdfByIP[clientIP]; ip != nil {
			got = ip.refs
		}
		s.kdfMu.Unlock()
		if got == want {
			return
		}
		if time.Now().After(deadline) {
			t.Fatalf("%s has %d KDF holders and waiters, want %d", clientIP, got, want)
		}
		time.Sleep(time.Millisecond)
	}
}

func TestKDFWaitIsBounded(t *testing.T) {
	setKDFWait(t, 50*time.Millisecond)
	s := kdfService(1)
	if err := s.acquireKDF(context.Background(), "192.0.2.1"); err != nil {
		t.Fatal(err)
	}
	start := time.Now()
	if err := s.acquireKDF(context.Background(), "192.0.2.2"); !errors.Is(err, errKDFServerBusy) {
		t.Fatalf("acquire with every slot held = %v, want errKDFServerBusy", err)
	}
	if elapsed := time.Since(start); elapsed > time.Second {
		t.Fatalf("waited %v for a slot", elapsed)
	}
	s.releaseKDF("192.0.2.1")
	if err := s.acquireKDF(context.Background(), "192.0.2.2"); err != nil {
		t.Fatalf("acquire after release = %v", err)
	}
}

func TestKDFOneSlotPerClientIP(t *testing.T) {
	setKDFWait(t, time.Minute)
	s := kdfService(maxConcurrentKDF)
	ctx := context.Background()
	if err := s.acquireKDF(ctx, "192.0.2.1"); err != nil {
		t.Fatal(err)
	}
	second := make(chan error, 1)
	go func() { second <- s.acquireKDF(ctx, "192.0.2.1") }()
	waitKDFRefs(t, s, "192.0.2.1", 2)
	select {
	case err := <-second:
		t.Fatalf("second acquire from the same IP returned %v while the first held its slot", err)
	case <-time.After(100 * time.Millisecond):
	}
	if err := s.acquireKDF(ctx, "192.0.2.2"); err != nil {
		t.Fatalf("acquire from another IP = %v", err)
	}
	if n := len(s.kdfSlots); n != 2 {
		t.Fatalf("%d global slots held, want 2: one per IP", n)
	}
	s.releaseKDF("192.0.2.1")
	if err := <-second; err != nil {
		t.Fatalf("waiting acquire after release = %v", err)
	}
	s.releaseKDF("192.0.2.1")
	s.releaseKDF("192.0.2.2")

	setKDFWait(t, 50*time.Millisecond)
	if err := s.acquireKDF(ctx, "192.0.2.1"); err != nil {
		t.Fatal(err)
	}
	start := time.Now()
	if err := s.acquireKDF(ctx, "192.0.2.1"); !errors.Is(err, errKDFIPBusy) || time.Since(start) < kdfWait {
		t.Fatalf("acquire while the same IP never releases = %v after %v, want errKDFIPBusy after %v", err, time.Since(start), kdfWait)
	}
	cancelled, cancel := context.WithCancel(ctx)
	cancel()
	if err := s.acquireKDF(cancelled, "192.0.2.1"); !errors.Is(err, context.Canceled) {
		t.Fatalf("cancelled acquire = %v", err)
	}
	s.releaseKDF("192.0.2.1")
	if len(s.kdfByIP) != 0 || len(s.kdfSlots) != 0 {
		t.Fatalf("after every release: %d IPs, %d slots held", len(s.kdfByIP), len(s.kdfSlots))
	}
}

func BenchmarkHashPassword(b *testing.B) {
	for b.Loop() {
		hashPassword("a reasonably long password")
	}
}

func TestChangePassword(t *testing.T) {
	f := newFixture(t)
	alice, sess, err := f.svc.register(f.ctx, testIP, "alice", "Alice", testPassword)
	if err != nil {
		t.Fatal(err)
	}
	_, other, err := f.svc.login(f.ctx, testIP, "alice", testPassword)
	if err != nil {
		t.Fatal(err)
	}
	_, bobSess, err := f.svc.register(f.ctx, testIP, "bob", "Bob", testPassword)
	if err != nil {
		t.Fatal(err)
	}
	const newPassword = "another-password-456"

	for _, tc := range []struct{ current, next, field string }{
		{"", newPassword, "current_password"},
		{strings.Repeat("p", 257), newPassword, "current_password"},
		{testPassword, "short", "new_password"},
		{testPassword, strings.Repeat("p", 257), "new_password"},
		{"not-the-password", newPassword, "current_password"},
	} {
		wantFieldError(t, f.svc.changePassword(f.ctx, testIP, alice.ID, sess.ID, tc.current, tc.next), tc.field)
	}

	if err := f.svc.changePassword(f.ctx, testIP, alice.ID, sess.ID, testPassword, newPassword); err != nil {
		t.Fatal(err)
	}
	var hash string
	if err := f.pool.QueryRow(f.ctx, `SELECT password_hash FROM users WHERE id = $1`, alice.ID).Scan(&hash); err != nil {
		t.Fatal(err)
	}
	if !strings.HasPrefix(hash, "$argon2id$") {
		t.Fatalf("stored hash header = %q", hash[:min(len(hash), 12)])
	}
	_, _, err = f.svc.login(f.ctx, testIP, "alice", testPassword)
	wantErr(t, err, errUnauthenticated)
	if _, _, err := f.svc.login(f.ctx, testIP, "alice", newPassword); err != nil {
		t.Fatalf("login with the new password: %v", err)
	}
	for _, tc := range []struct {
		token string
		alive bool
	}{{sess.Token, true}, {other.Token, false}, {bobSess.Token, true}} {
		if _, _, err := f.svc.AuthenticateSession(f.ctx, tc.token); (err == nil) != tc.alive {
			t.Errorf("session alive = %v, want %v", err == nil, tc.alive)
		}
	}
	wantFieldError(t, f.svc.changePassword(f.ctx, testIP, alice.ID, sess.ID, testPassword, newPassword), "current_password")
}

func TestPasswordChangedNotification(t *testing.T) {
	f := newFixture(t)
	alice, sess, err := f.svc.register(f.ctx, testIP, "alice", "Alice", testPassword)
	if err != nil {
		t.Fatal(err)
	}
	if _, _, err := f.svc.login(f.ctx, testIP, "alice", testPassword); err != nil {
		t.Fatal(err)
	}
	if err := f.svc.logoutAll(f.ctx, alice.ID, sess.ID); err != nil {
		t.Fatal(err)
	}
	wantFieldError(t, f.svc.changePassword(f.ctx, testIP, alice.ID, sess.ID, "not-the-password", "another-password-456"),
		"current_password")
	if got := f.notifications(alice.ID); len(got) != 0 {
		t.Fatalf("register, login, logout-all or a failed change notified: %+v", got)
	}

	if err := f.svc.changePassword(f.ctx, testIP, alice.ID, sess.ID, testPassword, "another-password-456"); err != nil {
		t.Fatal(err)
	}
	want := notificationRow{Kind: "password_changed", Title: "Your password was changed",
		Body: "All your other sessions were signed out. If this wasn't you, contact your server's admin."}
	if got := f.notifications(alice.ID); len(got) != 1 || got[0] != want {
		t.Fatalf("notifications = %+v, want [%+v]", got, want)
	}
}
