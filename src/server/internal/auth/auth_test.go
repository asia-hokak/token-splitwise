package auth

import (
	"context"
	"crypto/sha256"
	"encoding/base64"
	"errors"
	"fmt"
	"math"
	"strings"
	"sync"
	"testing"
	"time"

	"github.com/jackc/pgx/v5"
	"github.com/jackc/pgx/v5/pgxpool"
	"golang.org/x/crypto/argon2"

	"github.com/asia-hokak/token-splitwise/server/internal/accounting"
	"github.com/asia-hokak/token-splitwise/server/internal/accounting/ledger"
	"github.com/asia-hokak/token-splitwise/server/internal/management/api"
	"github.com/asia-hokak/token-splitwise/server/internal/storage"
	"github.com/asia-hokak/token-splitwise/server/internal/storage/storagetest"
)

// fakeRevoker also checks the triggering change is visible in tx but not yet committed.
type fakeRevoker struct {
	t    *testing.T
	pool *pgxpool.Pool
	fail error

	mu    sync.Mutex
	calls []string
}

func (f *fakeRevoker) record(ctx context.Context, tx pgx.Tx, call, inTx, committed string, args ...any) error {
	f.mu.Lock()
	f.calls = append(f.calls, call)
	f.mu.Unlock()
	var seenInTx, seenCommitted bool
	if err := tx.QueryRow(ctx, inTx, args...).Scan(&seenInTx); err != nil {
		f.t.Errorf("revoker: query in tx: %v", err)
	}
	if err := f.pool.QueryRow(ctx, committed, args...).Scan(&seenCommitted); err != nil {
		f.t.Errorf("revoker: query outside tx: %v", err)
	}
	if seenInTx || !seenCommitted {
		f.t.Errorf("revoker %s: row visible in tx=%v (want false), committed=%v (want true)", call, seenInTx, seenCommitted)
	}
	return f.fail
}

func (f *fakeRevoker) RevokeDirectShares(ctx context.Context, tx pgx.Tx, a, b string) error {
	q := `SELECT EXISTS (SELECT 1 FROM friendships WHERE user_a = least($1::uuid, $2::uuid) AND user_b = greatest($1::uuid, $2::uuid))`
	return f.record(ctx, tx, "direct:"+a+":"+b, q, q, a, b)
}

func (f *fakeRevoker) RevokeGroupShares(ctx context.Context, tx pgx.Tx, groupID, memberID, actorID string) error {
	q := `SELECT EXISTS (SELECT 1 FROM group_members WHERE group_id = $1 AND user_id = $2)`
	return f.record(ctx, tx, "group:"+groupID+":"+memberID+":"+actorID, q, q, groupID, memberID)
}

func (f *fakeRevoker) takeCalls() []string {
	f.mu.Lock()
	defer f.mu.Unlock()
	c := f.calls
	f.calls = nil
	return c
}

type fixture struct {
	t       *testing.T
	ctx     context.Context
	pool    *pgxpool.Pool
	svc     *Service
	revoker *fakeRevoker
}

func newFixture(t *testing.T) *fixture {
	t.Helper()
	pool := storagetest.NewDB(t)
	rv := &fakeRevoker{t: t, pool: pool}
	return &fixture{t: t, ctx: context.Background(), pool: pool, svc: New(pool, rv), revoker: rv}
}

const testPassword = "test-password-123"

const testIP = "192.0.2.1"

func (f *fixture) register(handle string) user {
	f.t.Helper()
	u, _, err := f.svc.register(f.ctx, testIP, handle, strings.ToUpper(handle), testPassword)
	if err != nil {
		f.t.Fatalf("register %s: %v", handle, err)
	}
	return u
}

func (f *fixture) befriend(a, b user) {
	f.t.Helper()
	fr, err := f.svc.sendFriendRequest(f.ctx, a.ID, b.Handle)
	if err != nil {
		f.t.Fatalf("send friend request: %v", err)
	}
	if _, err := f.svc.respondFriendRequest(f.ctx, b.ID, fr.ID, true); err != nil {
		f.t.Fatalf("accept friend request: %v", err)
	}
}

func (f *fixture) exec(sql string, args ...any) {
	f.t.Helper()
	if _, err := f.pool.Exec(f.ctx, sql, args...); err != nil {
		f.t.Fatalf("exec %q: %v", sql, err)
	}
}

// A settlement "from paid to" posts debtor = to, creditor = from.
func (f *fixture) settle(from, to user, nanos int64) { f.settleIn("", from, to, nanos) }

func (f *fixture) settleIn(groupID string, from, to user, nanos int64) {
	f.t.Helper()
	var id string
	if err := f.pool.QueryRow(f.ctx, `INSERT INTO settlements (from_id, to_id, group_id, amount_nano, status, resolved_at)
		VALUES ($1, $2, NULLIF($4, '')::uuid, $3, 'confirmed', now()) RETURNING id`, from.ID, to.ID, nanos, groupID).Scan(&id); err != nil {
		f.t.Fatal(err)
	}
	f.exec(`INSERT INTO ledger_entries (kind, debtor_id, creditor_id, group_id, amount_nano, settlement_id)
		VALUES ('settlement', $1, $2, NULLIF($5, '')::uuid, $3, $4)`, to.ID, from.ID, nanos, id, groupID)
}

func wantErr(t *testing.T, err, want error) {
	t.Helper()
	if !errors.Is(err, want) {
		t.Fatalf("err = %v, want %v", err, want)
	}
}

func wantFieldError(t *testing.T, err error, field string) {
	t.Helper()
	var ve *api.ValidationError
	if !errors.As(err, &ve) || ve.Fields[field] == "" {
		t.Fatalf("err = %v, want a validation error on %q", err, field)
	}
}

func TestRegisterAndLogin(t *testing.T) {
	f := newFixture(t)

	u, sess, err := f.svc.register(f.ctx, testIP, "alice", "Alice", testPassword)
	if err != nil {
		t.Fatal(err)
	}
	if u.Handle != "alice" || u.DisplayName != "Alice" || !isUUID(u.ID) {
		t.Fatalf("user = %+v", u)
	}
	if !strings.HasPrefix(sess.Token, "tss_") || len(sess.Token) != tokenLen {
		t.Fatalf("token shape: prefix/len wrong (len %d)", len(sess.Token))
	}
	if ttl := time.Until(sess.ExpiresAt); ttl < sessionTTL-time.Minute || ttl > sessionTTL+time.Minute {
		t.Fatalf("session ttl = %v, want about %v", ttl, sessionTTL)
	}
	if ttl, want := time.Until(sess.ExpiresAt), 60*24*time.Hour; ttl < want-time.Minute || ttl > want+time.Minute {
		t.Fatalf("session ttl = %v, want about 60 days", ttl)
	}
	uid, sid, err := f.svc.AuthenticateSession(f.ctx, sess.Token)
	if err != nil || uid != u.ID || sid != sess.ID {
		t.Fatalf("AuthenticateSession = %q, %q, %v", uid, sid, err)
	}

	lu, lsess, err := f.svc.login(f.ctx, testIP, "alice", testPassword)
	if err != nil || lu != u {
		t.Fatalf("Login = %+v, %v", lu, err)
	}
	if lsess.Token == sess.Token || lsess.ID == sess.ID {
		t.Fatal("login reused the registration session")
	}
	if got, err := f.svc.user(f.ctx, u.ID); err != nil || got != u {
		t.Fatalf("User = %+v, %v", got, err)
	}

	_, _, err = f.svc.register(f.ctx, testIP, "alice", "Other", testPassword)
	wantErr(t, err, errConflict)
}

func TestRegisterValidation(t *testing.T) {
	f := newFixture(t)
	for _, tc := range []struct{ handle, name, password, field string }{
		{"Al", "A", testPassword, "handle"},
		{"has-dash", "A", testPassword, "handle"},
		{"alice", "", testPassword, "display_name"},
		{"alice", "   ", testPassword, "display_name"},
		{"alice", strings.Repeat("é", 65), testPassword, "display_name"},
		{"alice", "A", "short", "password"},
		{"alice", "A", strings.Repeat("p", 257), "password"},
	} {
		_, _, err := f.svc.register(f.ctx, testIP, tc.handle, tc.name, tc.password)
		wantFieldError(t, err, tc.field)
	}
	if _, _, err := f.svc.register(f.ctx, testIP, "bob", strings.Repeat("é", 64), "123456789012"); err != nil {
		t.Fatal(err)
	}
}

func TestLoginFailuresAreIndistinguishable(t *testing.T) {
	f := newFixture(t)
	f.register("alice")

	start := time.Now()
	_, _, wrongErr := f.svc.login(f.ctx, testIP, "alice", "not-the-password")
	wrongTook := time.Since(start)
	start = time.Now()
	_, _, unknownErr := f.svc.login(f.ctx, testIP, "nobody", "not-the-password")
	unknownTook := time.Since(start)

	if wrongErr != errUnauthenticated || unknownErr != errUnauthenticated {
		t.Fatalf("wrong password err = %v, unknown handle err = %v; want both ErrUnauthenticated", wrongErr, unknownErr)
	}
	// Loose bound: CI timing is noisy.
	if unknownTook < wrongTook/3 {
		t.Errorf("unknown handle took %v, wrong password %v: dummy hash not verified?", unknownTook, wrongTook)
	}
	_, _, err := f.svc.login(f.ctx, testIP, "alice", "")
	wantFieldError(t, err, "password")
}

func TestLoginRejectsCorruptStoredHash(t *testing.T) {
	f := newFixture(t)
	f.register("alice")
	f.exec(`UPDATE users SET password_hash = 'garbage' WHERE handle = 'alice'`)
	_, _, err := f.svc.login(f.ctx, testIP, "alice", testPassword)
	wantErr(t, err, errUnauthenticated)
}

func TestSessionExpiryAndRevocation(t *testing.T) {
	f := newFixture(t)
	u, sess, err := f.svc.register(f.ctx, testIP, "alice", "Alice", testPassword)
	if err != nil {
		t.Fatal(err)
	}
	_, other, err := f.svc.login(f.ctx, testIP, "alice", testPassword)
	if err != nil {
		t.Fatal(err)
	}

	f.exec(`UPDATE sessions SET created_at = now() - interval '15 days', expires_at = now() - interval '1 second' WHERE id = $1`, sess.ID)
	_, _, err = f.svc.AuthenticateSession(f.ctx, sess.Token)
	wantErr(t, err, errUnauthenticated)

	if _, _, err := f.svc.AuthenticateSession(f.ctx, other.Token); err != nil {
		t.Fatalf("unexpired session rejected: %v", err)
	}
	if err := f.svc.logout(f.ctx, f.register("mallory").ID, other.ID); err != nil {
		t.Fatal(err)
	}
	if _, _, err := f.svc.AuthenticateSession(f.ctx, other.Token); err != nil {
		t.Fatalf("session revoked by another user: %v", err)
	}
	if err := f.svc.logout(f.ctx, u.ID, other.ID); err != nil {
		t.Fatal(err)
	}
	_, _, err = f.svc.AuthenticateSession(f.ctx, other.Token)
	wantErr(t, err, errUnauthenticated)
	if err := f.svc.logout(f.ctx, u.ID, other.ID); err != nil {
		t.Fatalf("second logout: %v", err)
	}

	_, key, err := f.svc.createAPIKey(f.ctx, u.ID, "k")
	if err != nil {
		t.Fatal(err)
	}
	for _, bad := range []string{"", "tss_", "Bearer " + other.Token, other.Token + "x", key, "tss_" + key[4:]} {
		if _, _, err := f.svc.AuthenticateSession(f.ctx, bad); !errors.Is(err, errUnauthenticated) {
			t.Errorf("AuthenticateSession(%d-char input) err = %v", len(bad), err)
		}
	}
}

func (f *fixture) countSessions(userID string) (rows, live int) {
	f.t.Helper()
	err := f.pool.QueryRow(f.ctx, `SELECT count(*), count(*) FILTER (WHERE revoked_at IS NULL AND expires_at > now())
		FROM sessions WHERE user_id = $1`, userID).Scan(&rows, &live)
	if err != nil {
		f.t.Fatal(err)
	}
	return rows, live
}

func (f *fixture) sessionExists(id string) bool {
	f.t.Helper()
	var ok bool
	if err := f.pool.QueryRow(f.ctx, `SELECT EXISTS (SELECT 1 FROM sessions WHERE id = $1)`, id).Scan(&ok); err != nil {
		f.t.Fatal(err)
	}
	return ok
}

func TestSessionCapEvictsOldest(t *testing.T) {
	f := newFixture(t)
	alice, first, err := f.svc.register(f.ctx, testIP, "alice", "Alice", testPassword)
	if err != nil {
		t.Fatal(err)
	}
	bob := f.register("bob")
	var second string
	for i := range maxSessions - 1 {
		err := storage.WithTx(f.ctx, f.pool, func(tx pgx.Tx) error {
			s, _, err := createSession(f.ctx, tx, alice.ID)
			if i == 0 {
				second = s.ID
			}
			return err
		})
		if err != nil {
			t.Fatal(err)
		}
	}
	if rows, live := f.countSessions(alice.ID); rows != maxSessions || live != maxSessions {
		t.Fatalf("before login: rows = %d, live = %d", rows, live)
	}

	if err := f.svc.logout(f.ctx, alice.ID, second); err != nil {
		t.Fatal(err)
	}
	if _, _, err := f.svc.login(f.ctx, testIP, "alice", testPassword); err != nil {
		t.Fatal(err)
	}
	if rows, live := f.countSessions(alice.ID); rows != maxSessions || live != maxSessions {
		t.Fatalf("after replacing a revoked session: rows = %d, live = %d", rows, live)
	}
	if f.sessionExists(second) || !f.sessionExists(first.ID) {
		t.Fatal("the revoked session should go before any live one")
	}

	_, newest, err := f.svc.login(f.ctx, testIP, "alice", testPassword)
	if err != nil {
		t.Fatal(err)
	}
	if rows, live := f.countSessions(alice.ID); rows != maxSessions || live != maxSessions {
		t.Fatalf("after eviction: rows = %d, live = %d", rows, live)
	}
	if f.sessionExists(first.ID) || !f.sessionExists(newest.ID) {
		t.Fatal("the oldest session was not the one evicted")
	}
	if _, live := f.countSessions(bob.ID); live != 1 {
		t.Fatalf("bob's live sessions = %d, want 1", live)
	}
}

// cheapHash is a valid argon2id hash at minimal cost, so many logins can run at once.
func cheapHash(password string) string {
	salt := make([]byte, argonSaltLen)
	key := argon2.IDKey([]byte(password), salt, 1, 64, 1, argonKeyLen)
	b64 := base64.RawStdEncoding
	return fmt.Sprintf("$argon2id$v=%d$m=64,t=1,p=1$%s$%s", argon2.Version, b64.EncodeToString(salt), b64.EncodeToString(key))
}

func TestConcurrentLoginsRespectSessionCap(t *testing.T) {
	f := newFixture(t)
	alice := f.register("alice")
	f.exec(`UPDATE users SET password_hash = $1 WHERE id = $2`, cheapHash(testPassword), alice.ID)

	const n = maxSessions + 10
	errs := make([]error, n)
	var wg sync.WaitGroup
	for i := range n {
		wg.Go(func() { _, _, errs[i] = f.svc.login(f.ctx, fmt.Sprint("192.0.2.", i), "alice", testPassword) })
	}
	wg.Wait()
	for _, err := range errs {
		if err != nil {
			t.Fatalf("login: %v", err)
		}
	}
	if rows, live := f.countSessions(alice.ID); rows != maxSessions || live != maxSessions {
		t.Fatalf("rows = %d, live = %d; want %d", rows, live, maxSessions)
	}
}

func TestSecretsAreStoredOnlyAsHashes(t *testing.T) {
	f := newFixture(t)
	u, sess, err := f.svc.register(f.ctx, testIP, "alice", "Alice", testPassword)
	if err != nil {
		t.Fatal(err)
	}
	k, secret, err := f.svc.createAPIKey(f.ctx, u.ID, "laptop")
	if err != nil {
		t.Fatal(err)
	}

	var sessHash []byte
	var sessRow string
	if err := f.pool.QueryRow(f.ctx, `SELECT token_hash, s::text FROM sessions s WHERE id = $1`, sess.ID).Scan(&sessHash, &sessRow); err != nil {
		t.Fatal(err)
	}
	if want := sha256.Sum256([]byte(sess.Token)); string(sessHash) != string(want[:]) {
		t.Error("sessions.token_hash is not SHA-256 of the token")
	}
	if strings.Contains(sessRow, sess.Token[4:20]) {
		t.Error("sessions row contains part of the token")
	}

	var keyHash []byte
	var prefix, keyRow string
	if err := f.pool.QueryRow(f.ctx, `SELECT key_hash, prefix, k::text FROM api_keys k WHERE id = $1`, k.ID).Scan(&keyHash, &prefix, &keyRow); err != nil {
		t.Fatal(err)
	}
	if want := sha256.Sum256([]byte(secret)); string(keyHash) != string(want[:]) {
		t.Error("api_keys.key_hash is not SHA-256 of the secret")
	}
	if prefix != secret[:12] || k.Prefix != prefix || !strings.HasPrefix(prefix, "tsk_") {
		t.Errorf("prefix = %q, want the first 12 characters of the secret", prefix)
	}
	if strings.Contains(keyRow, secret[:13]) {
		t.Error("api_keys row contains more of the secret than the prefix")
	}

	var userRow string
	if err := f.pool.QueryRow(f.ctx, `SELECT u::text FROM users u WHERE id = $1`, u.ID).Scan(&userRow); err != nil {
		t.Fatal(err)
	}
	if strings.Contains(userRow, testPassword) {
		t.Error("users row contains the password")
	}
}

func TestAPIKeys(t *testing.T) {
	f := newFixture(t)
	alice := f.register("alice")
	bob := f.register("bob")

	_, _, err := f.svc.createAPIKey(f.ctx, alice.ID, "")
	wantFieldError(t, err, "name")
	first, firstSecret, err := f.svc.createAPIKey(f.ctx, alice.ID, "first")
	if err != nil {
		t.Fatal(err)
	}
	second, secondSecret, err := f.svc.createAPIKey(f.ctx, alice.ID, "second")
	if err != nil {
		t.Fatal(err)
	}
	if !strings.HasPrefix(firstSecret, "tsk_") || len(firstSecret) != tokenLen || firstSecret == secondSecret {
		t.Fatal("bad secret shape")
	}

	page, err := f.svc.listAPIKeys(f.ctx, alice.ID, 1, "")
	if err != nil || len(page) != 2 || page[0].ID != second.ID {
		t.Fatalf("first page = %+v, %v; want 2 rows (limit+1), newest first", page, err)
	}
	page, err = f.svc.listAPIKeys(f.ctx, alice.ID, 1, page[0].ID)
	if err != nil || len(page) != 1 || page[0].ID != first.ID {
		t.Fatalf("second page = %+v, %v", page, err)
	}
	if page, _ := f.svc.listAPIKeys(f.ctx, bob.ID, 10, ""); len(page) != 0 {
		t.Fatalf("bob sees alice's keys: %+v", page)
	}
	_, err = f.svc.listAPIKeys(f.ctx, alice.ID, 10, "not-a-uuid")
	wantFieldError(t, err, "cursor")

	if uid, err := f.svc.AuthenticateProxyKey(f.ctx, firstSecret); err != nil || uid != alice.ID {
		t.Fatalf("AuthenticateProxyKey = %q, %v", uid, err)
	}
	lastUsed := func() time.Time {
		var at time.Time
		if err := f.pool.QueryRow(f.ctx, `SELECT last_used_at FROM api_keys WHERE id = $1`, first.ID).Scan(&at); err != nil {
			t.Fatal(err)
		}
		return at
	}
	touched := lastUsed()
	if _, err := f.svc.AuthenticateProxyKey(f.ctx, firstSecret); err != nil {
		t.Fatal(err)
	}
	if !lastUsed().Equal(touched) {
		t.Error("last_used_at rewritten within a minute")
	}
	f.exec(`UPDATE api_keys SET last_used_at = now() - interval '2 minutes' WHERE id = $1`, first.ID)
	if _, err := f.svc.AuthenticateProxyKey(f.ctx, firstSecret); err != nil {
		t.Fatal(err)
	}
	if time.Since(lastUsed()) > time.Minute {
		t.Error("stale last_used_at not refreshed")
	}

	wantErr(t, f.svc.revokeAPIKey(f.ctx, bob.ID, first.ID), errNotFound)
	wantErr(t, f.svc.revokeAPIKey(f.ctx, alice.ID, "not-a-uuid"), errNotFound)
	if err := f.svc.revokeAPIKey(f.ctx, alice.ID, first.ID); err != nil {
		t.Fatal(err)
	}
	wantErr(t, f.svc.revokeAPIKey(f.ctx, alice.ID, first.ID), errNotFound)
	_, err = f.svc.AuthenticateProxyKey(f.ctx, firstSecret)
	wantErr(t, err, errUnauthenticated)
	if page, _ := f.svc.listAPIKeys(f.ctx, alice.ID, 10, ""); len(page) != 1 || page[0].ID != second.ID {
		t.Fatalf("list after revoke = %+v", page)
	}

	_, sess, err := f.svc.login(f.ctx, testIP, "alice", testPassword)
	if err != nil {
		t.Fatal(err)
	}
	for _, bad := range []string{sess.Token, "tsk_" + sess.Token[4:], "", secondSecret[:tokenLen-1], "x" + secondSecret[1:]} {
		if _, err := f.svc.AuthenticateProxyKey(f.ctx, bad); !errors.Is(err, errUnauthenticated) {
			t.Errorf("AuthenticateProxyKey(%d-char input) err = %v", len(bad), err)
		}
	}
}

func TestConcurrentAPIKeyCreatesRespectCap(t *testing.T) {
	f := newFixture(t)
	alice, bob := f.register("alice"), f.register("bob")

	const n = maxAPIKeys + 5
	keys := make([]apiKey, n)
	errs := make([]error, n)
	var wg sync.WaitGroup
	for i := range n {
		wg.Go(func() { keys[i], _, errs[i] = f.svc.createAPIKey(f.ctx, alice.ID, "k") })
	}
	wg.Wait()
	var created []apiKey
	for i, err := range errs {
		switch {
		case err == nil:
			created = append(created, keys[i])
		case !errors.Is(err, errConflict):
			t.Fatalf("unexpected error: %v", err)
		}
	}
	var active int
	if err := f.pool.QueryRow(f.ctx, `SELECT count(*) FROM api_keys WHERE user_id = $1 AND revoked_at IS NULL`, alice.ID).Scan(&active); err != nil {
		t.Fatal(err)
	}
	if len(created) != maxAPIKeys || active != maxAPIKeys {
		t.Fatalf("created = %d, active = %d; want %d", len(created), active, maxAPIKeys)
	}

	if _, _, err := f.svc.createAPIKey(f.ctx, bob.ID, "k"); err != nil {
		t.Fatalf("alice's cap blocked bob: %v", err)
	}
	if err := f.svc.revokeAPIKey(f.ctx, alice.ID, created[0].ID); err != nil {
		t.Fatal(err)
	}
	if _, _, err := f.svc.createAPIKey(f.ctx, alice.ID, "k"); err != nil {
		t.Fatalf("create after revoking one: %v", err)
	}
	_, _, err := f.svc.createAPIKey(f.ctx, alice.ID, "k")
	wantErr(t, err, errConflict)
}

func TestFriendRequestLifecycle(t *testing.T) {
	f := newFixture(t)
	alice, bob, carol := f.register("alice"), f.register("bob"), f.register("carol")

	_, err := f.svc.sendFriendRequest(f.ctx, alice.ID, "nobody")
	wantErr(t, err, errNotFound)
	_, err = f.svc.sendFriendRequest(f.ctx, alice.ID, "alice")
	wantFieldError(t, err, "handle")
	_, err = f.svc.sendFriendRequest(f.ctx, alice.ID, "Bad-Handle")
	wantFieldError(t, err, "handle")

	fr, err := f.svc.sendFriendRequest(f.ctx, alice.ID, "bob")
	if err != nil {
		t.Fatal(err)
	}
	if fr.Status != "pending" || fr.From.ID != alice.ID || fr.To.ID != bob.ID || fr.From.Handle != "alice" {
		t.Fatalf("request = %+v", fr)
	}
	var kind, subjectType, subjectID string
	if err := f.pool.QueryRow(f.ctx, `SELECT kind, subject_type, subject_id FROM notifications WHERE user_id = $1`, bob.ID).
		Scan(&kind, &subjectType, &subjectID); err != nil {
		t.Fatalf("recipient notification: %v", err)
	}
	if kind != "friend_request" || subjectType != "friend_request" || subjectID != fr.ID {
		t.Fatalf("notification = %s %s %s", kind, subjectType, subjectID)
	}

	_, err = f.svc.sendFriendRequest(f.ctx, alice.ID, "bob")
	wantErr(t, err, errConflict)
	_, err = f.svc.sendFriendRequest(f.ctx, bob.ID, "alice")
	wantErr(t, err, errConflict)

	in, err := f.svc.listFriendRequests(f.ctx, bob.ID, "incoming", 10, "")
	if err != nil || len(in) != 1 || in[0].ID != fr.ID {
		t.Fatalf("bob incoming = %+v, %v", in, err)
	}
	out, err := f.svc.listFriendRequests(f.ctx, alice.ID, "outgoing", 10, "")
	if err != nil || len(out) != 1 || out[0].ID != fr.ID {
		t.Fatalf("alice outgoing = %+v, %v", out, err)
	}
	if in, _ := f.svc.listFriendRequests(f.ctx, alice.ID, "incoming", 10, ""); len(in) != 0 {
		t.Fatalf("alice incoming = %+v", in)
	}
	_, err = f.svc.listFriendRequests(f.ctx, alice.ID, "sideways", 10, "")
	wantFieldError(t, err, "direction")

	_, err = f.svc.respondFriendRequest(f.ctx, carol.ID, fr.ID, true)
	wantErr(t, err, errNotFound)
	_, err = f.svc.respondFriendRequest(f.ctx, alice.ID, fr.ID, true)
	wantErr(t, err, errNotFound)
	_, err = f.svc.respondFriendRequest(f.ctx, bob.ID, "not-a-uuid", true)
	wantErr(t, err, errNotFound)

	accepted, err := f.svc.respondFriendRequest(f.ctx, bob.ID, fr.ID, true)
	if err != nil || accepted.Status != "accepted" {
		t.Fatalf("accept = %+v, %v", accepted, err)
	}
	_, err = f.svc.respondFriendRequest(f.ctx, bob.ID, fr.ID, false)
	wantErr(t, err, errConflict)
	for _, pair := range [][2]string{{alice.ID, bob.ID}, {bob.ID, alice.ID}} {
		if ok, err := areFriends(f.ctx, f.pool, pair[0], pair[1]); err != nil || !ok {
			t.Fatalf("AreFriends%v = %v, %v", pair, ok, err)
		}
	}
	if ok, _ := areFriends(f.ctx, f.pool, alice.ID, carol.ID); ok {
		t.Fatal("alice and carol are friends")
	}
	if in, _ := f.svc.listFriendRequests(f.ctx, bob.ID, "incoming", 10, ""); len(in) != 0 {
		t.Fatalf("accepted request still listed: %+v", in)
	}
	_, err = f.svc.sendFriendRequest(f.ctx, bob.ID, "alice")
	wantErr(t, err, errConflict)

	declined, err := f.svc.sendFriendRequest(f.ctx, carol.ID, "alice")
	if err != nil {
		t.Fatal(err)
	}
	if got, err := f.svc.respondFriendRequest(f.ctx, alice.ID, declined.ID, false); err != nil || got.Status != "declined" {
		t.Fatalf("decline = %+v, %v", got, err)
	}
	if ok, _ := areFriends(f.ctx, f.pool, alice.ID, carol.ID); ok {
		t.Fatal("decline created a friendship")
	}
	if _, err := f.svc.sendFriendRequest(f.ctx, carol.ID, "alice"); err != nil {
		t.Fatalf("resend after decline: %v", err)
	}
}

type notificationRow struct{ Kind, Title, Body, SubjectType, SubjectID string }

// An empty subject means NULL: neither subject column admits an empty string.
func (f *fixture) notifications(userID string) []notificationRow {
	f.t.Helper()
	rows, err := f.pool.Query(f.ctx, `SELECT kind, title, body, coalesce(subject_type, ''), coalesce(subject_id::text, '')
		FROM notifications WHERE user_id = $1 ORDER BY id`, userID)
	if err != nil {
		f.t.Fatal(err)
	}
	out, err := pgx.CollectRows(rows, pgx.RowToStructByPos[notificationRow])
	if err != nil {
		f.t.Fatal(err)
	}
	return out
}

func TestFriendRequestAcceptedNotification(t *testing.T) {
	f := newFixture(t)
	alice, bob, carol := f.register("alice"), f.register("bob"), f.register("carol")

	fr, err := f.svc.sendFriendRequest(f.ctx, alice.ID, bob.Handle)
	if err != nil {
		t.Fatal(err)
	}
	if _, err := f.svc.respondFriendRequest(f.ctx, bob.ID, fr.ID, true); err != nil {
		t.Fatal(err)
	}
	want := notificationRow{"friend_request_accepted", "@bob accepted your friend request",
		"BOB is now your friend.", "friend_request", fr.ID}
	if got := f.notifications(alice.ID); len(got) != 1 || got[0] != want {
		t.Fatalf("requester notifications = %+v, want [%+v]", got, want)
	}
	if got := f.notifications(bob.ID); len(got) != 1 || got[0].Kind != "friend_request" {
		t.Fatalf("accepter notifications = %+v, want only the original friend_request", got)
	}

	declined, err := f.svc.sendFriendRequest(f.ctx, carol.ID, alice.Handle)
	if err != nil {
		t.Fatal(err)
	}
	aliceBefore := len(f.notifications(alice.ID))
	if _, err := f.svc.respondFriendRequest(f.ctx, alice.ID, declined.ID, false); err != nil {
		t.Fatal(err)
	}
	if got := f.notifications(carol.ID); len(got) != 0 {
		t.Fatalf("decline notified the requester: %+v", got)
	}
	if got := len(f.notifications(alice.ID)); got != aliceBefore {
		t.Fatalf("decline changed the decliner's notifications: %d, want %d", got, aliceBefore)
	}
}

func TestFriendRequestAcceptRollsBackNotification(t *testing.T) {
	f := newFixture(t)
	alice, bob := f.register("alice"), f.register("bob")
	fr, err := f.svc.sendFriendRequest(f.ctx, alice.ID, bob.Handle)
	if err != nil {
		t.Fatal(err)
	}
	// A deferred trigger fails the commit, after the notification insert has succeeded.
	f.exec(`CREATE FUNCTION fail_at_commit() RETURNS trigger LANGUAGE plpgsql AS $$
		BEGIN RAISE EXCEPTION 'test: fail at commit'; END $$`)
	f.exec(`CREATE CONSTRAINT TRIGGER fail_at_commit AFTER INSERT ON notifications
		DEFERRABLE INITIALLY DEFERRED FOR EACH ROW EXECUTE FUNCTION fail_at_commit()`)

	if _, err := f.svc.respondFriendRequest(f.ctx, bob.ID, fr.ID, true); err == nil {
		t.Fatal("accept succeeded despite the failing commit")
	}
	if got := f.notifications(alice.ID); len(got) != 0 {
		t.Fatalf("notification survived the rollback: %+v", got)
	}
	if ok, _ := areFriends(f.ctx, f.pool, alice.ID, bob.ID); ok {
		t.Fatal("friendship survived the rollback")
	}
}

func TestConcurrentFriendRequestsCreateOne(t *testing.T) {
	f := newFixture(t)
	alice, bob := f.register("alice"), f.register("bob")

	const n = 8
	errs := make([]error, n)
	var wg sync.WaitGroup
	for i := range n {
		wg.Go(func() {
			from, to := alice, bob
			if i%2 == 1 {
				from, to = bob, alice
			}
			_, errs[i] = f.svc.sendFriendRequest(f.ctx, from.ID, to.Handle)
		})
	}
	wg.Wait()
	ok := 0
	for _, err := range errs {
		switch {
		case err == nil:
			ok++
		case !errors.Is(err, errConflict):
			t.Errorf("unexpected error: %v", err)
		}
	}
	var rows int
	if err := f.pool.QueryRow(f.ctx, `SELECT count(*) FROM friend_requests`).Scan(&rows); err != nil {
		t.Fatal(err)
	}
	if ok != 1 || rows != 1 {
		t.Fatalf("successes = %d, rows = %d; want 1 and 1", ok, rows)
	}
}

func TestListFriendsNetBalance(t *testing.T) {
	f := newFixture(t)
	alice, bob, carol, dave := f.register("alice"), f.register("bob"), f.register("carol"), f.register("dave")
	f.befriend(alice, bob)
	f.befriend(carol, alice)

	f.settle(alice, bob, 7_000_000_000)
	f.settle(bob, alice, 2_500_000_000)
	f.settle(dave, alice, 1)
	f.settle(bob, carol, 9)

	friends, err := f.svc.listFriends(f.ctx, alice.ID, 10, "")
	if err != nil || len(friends) != 2 {
		t.Fatalf("alice friends = %+v, %v", friends, err)
	}
	net := map[string]int64{}
	for _, fr := range friends {
		net[fr.User.ID] = fr.Net.Nanos()
		if fr.Since.IsZero() || fr.User.Handle == "" {
			t.Errorf("friend = %+v", fr)
		}
	}
	if net[bob.ID] != 4_500_000_000 || net[carol.ID] != 0 {
		t.Fatalf("alice nets = %v; want bob +4.5 USD, carol 0", net)
	}
	bobs, err := f.svc.listFriends(f.ctx, bob.ID, 10, "")
	if err != nil || len(bobs) != 1 || bobs[0].Net.Nanos() != -4_500_000_000 {
		t.Fatalf("bob friends = %+v, %v; want alice at -4.5 USD", bobs, err)
	}

	first, err := f.svc.listFriends(f.ctx, alice.ID, 1, "")
	if err != nil || len(first) != 2 || first[0].User.ID < first[1].User.ID {
		t.Fatalf("first page = %+v, %v", first, err)
	}
	rest, err := f.svc.listFriends(f.ctx, alice.ID, 1, first[0].User.ID)
	if err != nil || len(rest) != 1 || rest[0].User.ID != first[1].User.ID {
		t.Fatalf("second page = %+v, %v", rest, err)
	}
	if none, _ := f.svc.listFriends(f.ctx, dave.ID, 10, ""); len(none) != 0 {
		t.Fatalf("dave friends = %+v", none)
	}
}

func TestListFriendsNetIsTheDirectBalanceOnly(t *testing.T) {
	f := newFixture(t)
	alice, bob := f.register("alice"), f.register("bob")
	f.befriend(alice, bob)
	g, err := f.svc.createGroup(f.ctx, alice.ID, "Night Shift", nil)
	if err != nil {
		t.Fatal(err)
	}
	f.exec(`INSERT INTO group_members (group_id, user_id, role) VALUES ($1, $2, 'member')`, g.ID, bob.ID)
	f.settle(alice, bob, 3_000_000_000)
	f.settleIn(g.ID, alice, bob, 5_000_000_000)

	friends, err := f.svc.listFriends(f.ctx, alice.ID, 10, "")
	if err != nil || len(friends) != 1 || friends[0].Net.Nanos() != 3_000_000_000 {
		t.Fatalf("alice friends = %+v, %v; want bob at +3 USD", friends, err)
	}
	balances, err := ledger.New(f.pool).Balances(f.ctx, alice.ID)
	if err != nil {
		t.Fatal(err)
	}
	var direct []accounting.Money
	for _, e := range balances.Entries {
		if e.Counterparty.Type == "user" && e.Counterparty.ID == bob.ID {
			direct = append(direct, e.Net)
		}
	}
	if len(direct) != 1 || direct[0] != friends[0].Net {
		t.Fatalf("/balances direct entries with bob = %v, Friend.net = %v", direct, friends[0].Net)
	}
}

func TestListFriendsNetOverflow(t *testing.T) {
	f := newFixture(t)
	alice, bob := f.register("alice"), f.register("bob")
	f.befriend(alice, bob)
	f.settle(alice, bob, math.MaxInt64)
	f.settle(alice, bob, 1)

	_, err := f.svc.listFriends(f.ctx, alice.ID, 10, "")
	wantErr(t, err, accounting.ErrOverflow)
}

func TestRemoveFriend(t *testing.T) {
	f := newFixture(t)
	alice, bob, carol := f.register("alice"), f.register("bob"), f.register("carol")
	f.befriend(alice, bob)

	wantErr(t, f.svc.removeFriend(f.ctx, alice.ID, carol.ID), errNotFound)
	wantErr(t, f.svc.removeFriend(f.ctx, alice.ID, "nope"), errNotFound)
	if calls := f.revoker.takeCalls(); len(calls) != 0 {
		t.Fatalf("revoker called for a non-friend: %v", calls)
	}

	f.revoker.fail = errors.New("boom")
	if err := f.svc.removeFriend(f.ctx, alice.ID, bob.ID); err == nil || !errors.Is(err, f.revoker.fail) {
		t.Fatalf("err = %v, want the revoker's error", err)
	}
	if ok, _ := areFriends(f.ctx, f.pool, alice.ID, bob.ID); !ok {
		t.Fatal("friendship removed although revocation failed")
	}
	f.revoker.fail = nil
	f.revoker.takeCalls()

	if err := f.svc.removeFriend(f.ctx, bob.ID, alice.ID); err != nil {
		t.Fatal(err)
	}
	if calls := f.revoker.takeCalls(); len(calls) != 1 || calls[0] != "direct:"+bob.ID+":"+alice.ID {
		t.Fatalf("revoker calls = %v", calls)
	}
	if ok, _ := areFriends(f.ctx, f.pool, alice.ID, bob.ID); ok {
		t.Fatal("still friends")
	}
	wantErr(t, f.svc.removeFriend(f.ctx, alice.ID, bob.ID), errNotFound)
}

func TestGroupBasics(t *testing.T) {
	f := newFixture(t)
	owner, friend, stranger := f.register("owner"), f.register("friend"), f.register("stranger")
	f.befriend(owner, friend)

	desc := "weekend hacking"
	g, err := f.svc.createGroup(f.ctx, owner.ID, "Hackers", &desc)
	if err != nil {
		t.Fatal(err)
	}
	if g.Name != "Hackers" || g.Description != desc || g.MemberCount != 1 || g.MyRole != roleOwner {
		t.Fatalf("group = %+v", g)
	}
	_, err = f.svc.createGroup(f.ctx, owner.ID, "", nil)
	wantFieldError(t, err, "name")
	long := strings.Repeat("x", 501)
	_, err = f.svc.createGroup(f.ctx, owner.ID, "ok", &long)
	wantFieldError(t, err, "description")
	other, err := f.svc.createGroup(f.ctx, owner.ID, "Second", nil)
	if err != nil || other.Description != "" {
		t.Fatalf("second group = %+v, %v", other, err)
	}

	_, err = f.svc.addMember(f.ctx, owner.ID, g.ID, stranger.ID)
	wantErr(t, err, errNotFound)
	_, err = f.svc.addMember(f.ctx, owner.ID, g.ID, "00000000-0000-0000-0000-000000000000")
	wantErr(t, err, errNotFound)
	_, err = f.svc.addMember(f.ctx, owner.ID, g.ID, "bad")
	wantFieldError(t, err, "user_id")
	m, err := f.svc.addMember(f.ctx, owner.ID, g.ID, friend.ID)
	if err != nil || m.Role != roleMember || m.User.ID != friend.ID || m.User.Handle != "friend" {
		t.Fatalf("AddMember = %+v, %v", m, err)
	}
	_, err = f.svc.addMember(f.ctx, owner.ID, g.ID, friend.ID)
	wantErr(t, err, errConflict)

	if role, ok, err := memberRole(f.ctx, f.pool, g.ID, friend.ID, ""); err != nil || !ok || role != roleMember {
		t.Fatalf("memberRole = %q, %v, %v", role, ok, err)
	}
	if _, ok, err := memberRole(f.ctx, f.pool, g.ID, stranger.ID, ""); err != nil || ok {
		t.Fatalf("stranger memberRole ok = %v, %v", ok, err)
	}

	groups, err := f.svc.listGroups(f.ctx, owner.ID, 10, "")
	if err != nil || len(groups) != 2 || groups[0].ID != other.ID || groups[1].MemberCount != 2 {
		t.Fatalf("owner groups = %+v, %v", groups, err)
	}
	groups, err = f.svc.listGroups(f.ctx, friend.ID, 10, "")
	if err != nil || len(groups) != 1 || groups[0].MyRole != roleMember {
		t.Fatalf("friend groups = %+v, %v", groups, err)
	}

	members, err := f.svc.listMembers(f.ctx, friend.ID, g.ID, 1, "")
	if err != nil || len(members) != 2 {
		t.Fatalf("members page 1 = %+v, %v", members, err)
	}
	rest, err := f.svc.listMembers(f.ctx, friend.ID, g.ID, 1, members[0].User.ID)
	if err != nil || len(rest) != 1 || rest[0].User.ID != members[1].User.ID {
		t.Fatalf("members page 2 = %+v, %v", rest, err)
	}
	empty, err := f.svc.listMembers(f.ctx, friend.ID, g.ID, 1, rest[0].User.ID)
	if err != nil || len(empty) != 0 {
		t.Fatalf("members past the end = %+v, %v", empty, err)
	}

	newName := "Renamed"
	upd, err := f.svc.updateGroup(f.ctx, owner.ID, g.ID, newName, nil)
	if err != nil || upd.Name != newName || upd.Description != desc {
		t.Fatalf("update keeping description = %+v, %v", upd, err)
	}
	cleared := ""
	upd, err = f.svc.updateGroup(f.ctx, owner.ID, g.ID, newName, &cleared)
	if err != nil || upd.Description != "" {
		t.Fatalf("update clearing description = %+v, %v", upd, err)
	}
}

func TestGroupNonMemberGetsNotFound(t *testing.T) {
	f := newFixture(t)
	owner, member, outsider := f.register("owner"), f.register("member"), f.register("outsider")
	f.befriend(owner, member)
	f.befriend(outsider, member)
	g, err := f.svc.createGroup(f.ctx, owner.ID, "G", nil)
	if err != nil {
		t.Fatal(err)
	}
	if _, err := f.svc.addMember(f.ctx, owner.ID, g.ID, member.ID); err != nil {
		t.Fatal(err)
	}

	for _, groupID := range []string{g.ID, "00000000-0000-0000-0000-000000000000", "not-a-uuid"} {
		_, err := f.svc.getGroup(f.ctx, outsider.ID, groupID)
		wantErr(t, err, errNotFound)
		_, err = f.svc.listMembers(f.ctx, outsider.ID, groupID, 10, "")
		wantErr(t, err, errNotFound)
		_, err = f.svc.updateGroup(f.ctx, outsider.ID, groupID, "X", nil)
		wantErr(t, err, errNotFound)
		_, err = f.svc.addMember(f.ctx, outsider.ID, groupID, member.ID)
		wantErr(t, err, errNotFound)
		wantErr(t, f.svc.removeMember(f.ctx, outsider.ID, groupID, member.ID), errNotFound)
		wantErr(t, f.svc.removeMember(f.ctx, outsider.ID, groupID, outsider.ID), errNotFound)
	}
	_, err = f.svc.listMembers(f.ctx, outsider.ID, g.ID, 10, "00000000-0000-0000-0000-000000000001")
	wantErr(t, err, errNotFound)
	if groups, _ := f.svc.listGroups(f.ctx, outsider.ID, 10, ""); len(groups) != 0 {
		t.Fatalf("outsider sees groups: %+v", groups)
	}
	if got, err := f.svc.getGroup(f.ctx, owner.ID, g.ID); err != nil || got.Name != "G" {
		t.Fatalf("group changed by outsider? %+v, %v", got, err)
	}
	if calls := f.revoker.takeCalls(); len(calls) != 0 {
		t.Fatalf("revoker called: %v", calls)
	}
}

func TestGroupRoleRules(t *testing.T) {
	f := newFixture(t)
	owner, admin, admin2 := f.register("owner"), f.register("admin"), f.register("admin2")
	member, member2, outsider := f.register("member"), f.register("member2"), f.register("outsider")
	newbie := f.register("newbie")
	for _, u := range []user{admin, admin2, member, member2} {
		f.befriend(owner, u)
	}
	for _, actor := range []user{owner, admin, member, outsider} {
		f.befriend(actor, newbie)
	}

	// Admins are set in SQL: the contract has no endpoint that promotes a member.
	setup := func(t *testing.T) string {
		g, err := f.svc.createGroup(f.ctx, owner.ID, "G", nil)
		if err != nil {
			t.Fatal(err)
		}
		for _, u := range []user{admin, admin2, member, member2} {
			if _, err := f.svc.addMember(f.ctx, owner.ID, g.ID, u.ID); err != nil {
				t.Fatal(err)
			}
		}
		f.exec(`UPDATE group_members SET role = 'admin' WHERE group_id = $1 AND user_id IN ($2, $3)`, g.ID, admin.ID, admin2.ID)
		return g.ID
	}

	type action int
	const (
		update action = iota
		add
		remove
	)
	for _, tc := range []struct {
		name          string
		actor         user
		act           action
		target        user
		want          error
		wantRevokeFor *user
	}{
		{"owner updates", owner, update, user{}, nil, nil},
		{"admin updates", admin, update, user{}, nil, nil},
		{"member cannot update", member, update, user{}, errForbidden, nil},
		{"outsider cannot update", outsider, update, user{}, errNotFound, nil},

		{"owner adds", owner, add, newbie, nil, nil},
		{"admin adds", admin, add, newbie, nil, nil},
		{"member cannot add", member, add, newbie, errForbidden, nil},
		{"outsider cannot add", outsider, add, newbie, errNotFound, nil},

		{"owner removes member", owner, remove, member, nil, &member},
		{"owner removes admin", owner, remove, admin, nil, &admin},
		{"owner cannot leave", owner, remove, owner, errConflict, nil},
		{"owner removes non-member", owner, remove, outsider, errNotFound, nil},
		{"admin removes member", admin, remove, member, nil, &member},
		{"admin cannot remove admin", admin, remove, admin2, errForbidden, nil},
		{"admin cannot remove owner", admin, remove, owner, errForbidden, nil},
		{"admin leaves", admin, remove, admin, nil, &admin},
		{"member leaves", member, remove, member, nil, &member},
		{"member cannot remove member", member, remove, member2, errForbidden, nil},
		{"member cannot remove owner", member, remove, owner, errForbidden, nil},
		{"outsider cannot remove", outsider, remove, member, errNotFound, nil},
	} {
		t.Run(tc.name, func(t *testing.T) {
			groupID := setup(t)
			f.revoker.takeCalls()
			var err error
			switch tc.act {
			case update:
				_, err = f.svc.updateGroup(f.ctx, tc.actor.ID, groupID, "New name", nil)
			case add:
				_, err = f.svc.addMember(f.ctx, tc.actor.ID, groupID, tc.target.ID)
			case remove:
				err = f.svc.removeMember(f.ctx, tc.actor.ID, groupID, tc.target.ID)
			}
			if !errors.Is(err, tc.want) {
				t.Fatalf("err = %v, want %v", err, tc.want)
			}

			calls := f.revoker.takeCalls()
			if tc.wantRevokeFor == nil {
				if len(calls) != 0 {
					t.Fatalf("revoker calls = %v, want none", calls)
				}
			} else if len(calls) != 1 || calls[0] != "group:"+groupID+":"+tc.wantRevokeFor.ID+":"+tc.actor.ID {
				t.Fatalf("revoker calls = %v", calls)
			}
			if tc.act == remove && tc.target.ID != "" {
				_, stillMember, err := memberRole(f.ctx, f.pool, groupID, tc.target.ID, "")
				if err != nil {
					t.Fatal(err)
				}
				wasMember := tc.target.ID != outsider.ID
				if want := wasMember && tc.want != nil; stillMember != want {
					t.Fatalf("target still a member = %v, want %v", stillMember, want)
				}
			}
		})
	}
}

func TestRemoveMemberRollsBackWhenRevocationFails(t *testing.T) {
	f := newFixture(t)
	owner, member := f.register("owner"), f.register("member")
	f.befriend(owner, member)
	g, err := f.svc.createGroup(f.ctx, owner.ID, "G", nil)
	if err != nil {
		t.Fatal(err)
	}
	if _, err := f.svc.addMember(f.ctx, owner.ID, g.ID, member.ID); err != nil {
		t.Fatal(err)
	}
	f.revoker.fail = errors.New("boom")
	if err := f.svc.removeMember(f.ctx, owner.ID, g.ID, member.ID); !errors.Is(err, f.revoker.fail) {
		t.Fatalf("err = %v, want the revoker's error", err)
	}
	if _, ok, _ := memberRole(f.ctx, f.pool, g.ID, member.ID, ""); !ok {
		t.Fatal("member removed although revocation failed")
	}
}
