package resource

import (
	"bytes"
	"context"
	"errors"
	"maps"
	"slices"
	"sync"
	"testing"
	"time"

	"github.com/jackc/pgx/v5/pgxpool"

	"github.com/asia-hokak/token-splitwise/server/internal/accounting"
	"github.com/asia-hokak/token-splitwise/server/internal/auth"
	"github.com/asia-hokak/token-splitwise/server/internal/storage/storagetest"
)

var _ auth.ShareRevoker = (*Service)(nil)

type fixture struct {
	t    *testing.T
	ctx  context.Context
	pool *pgxpool.Pool
	s    *Service
	now  time.Time

	mu          sync.Mutex
	stopped     [][]string
	stopReasons map[string]error
}

func newFixture(t *testing.T) *fixture {
	t.Helper()
	pool := storagetest.NewDB(t)
	sealer, err := NewSealer(bytes.Repeat([]byte{0x42}, 32))
	if err != nil {
		t.Fatal(err)
	}
	f := &fixture{t: t, ctx: context.Background(), pool: pool, now: time.Now().UTC().Truncate(time.Second)}
	f.s = New(pool, sealer, NewGuard([]string{"127.0.0.1:8443"}))
	f.s.now = func() time.Time { return f.now }
	f.s.OnSharesStopped = func(stopped map[string]error) {
		f.mu.Lock()
		defer f.mu.Unlock()
		f.stopped = append(f.stopped, slices.Sorted(maps.Keys(stopped)))
		if f.stopReasons == nil {
			f.stopReasons = map[string]error{}
		}
		maps.Copy(f.stopReasons, stopped)
	}
	return f
}

// withPool returns a Service on a new pool of exactly maxConns connections to the test database.
func (f *fixture) withPool(maxConns int32) *Service {
	f.t.Helper()
	cfg := f.pool.Config().Copy()
	cfg.MinConns, cfg.MaxConns = 0, maxConns
	pool, err := pgxpool.NewWithConfig(f.ctx, cfg)
	if err != nil {
		f.t.Fatal(err)
	}
	f.t.Cleanup(pool.Close)
	s := New(pool, f.s.sealer, f.s.guard)
	s.now = f.s.now
	return s
}

func (f *fixture) exec(sql string, args ...any) {
	f.t.Helper()
	if _, err := f.pool.Exec(f.ctx, sql, args...); err != nil {
		f.t.Fatalf("%s: %v", sql, err)
	}
}

func (f *fixture) user(handle string) string {
	f.t.Helper()
	var id string
	if err := f.pool.QueryRow(f.ctx, `INSERT INTO users (handle, display_name, password_hash)
		VALUES ($1, $1, 'synthetic-hash') RETURNING id::text`, handle).Scan(&id); err != nil {
		f.t.Fatal(err)
	}
	return id
}

func (f *fixture) befriend(a, b string) {
	f.exec(`INSERT INTO friendships (user_a, user_b) VALUES (least($1::uuid, $2::uuid), greatest($1::uuid, $2::uuid))`, a, b)
}

func (f *fixture) unfriend(a, b string) {
	f.exec(`DELETE FROM friendships WHERE user_a = least($1::uuid, $2::uuid) AND user_b = greatest($1::uuid, $2::uuid)`, a, b)
}

func (f *fixture) group(name string, owner string, members ...string) string {
	f.t.Helper()
	var id string
	if err := f.pool.QueryRow(f.ctx, `INSERT INTO groups (name) VALUES ($1) RETURNING id::text`, name).Scan(&id); err != nil {
		f.t.Fatal(err)
	}
	f.exec(`INSERT INTO group_members (group_id, user_id, role) VALUES ($1, $2, 'owner')`, id, owner)
	for _, m := range members {
		f.exec(`INSERT INTO group_members (group_id, user_id, role) VALUES ($1, $2, 'member')`, id, m)
	}
	return id
}

func (f *fixture) provider(owner, visibility string, groups ...string) provider {
	f.t.Helper()
	p, err := f.s.createProvider(f.ctx, owner, providerCreate{
		Kind: kindAnthropic, DisplayName: "Claude", Credential: "synthetic-credential",
		Models: []string{"model-a", "model-b"}, Visibility: visibility, VisibleGroupIDs: groups,
	})
	if err != nil {
		f.t.Fatalf("CreateProvider: %v", err)
	}
	return p
}

func usd(s string) *accounting.Money {
	m, err := accounting.ParseUSD(s)
	if err != nil {
		panic(err)
	}
	return &m
}

func intp(n int) *int { return &n }

func (f *fixture) terms(models ...string) shareTerms {
	if len(models) == 0 {
		models = []string{"model-a"}
	}
	return shareTerms{EndsAt: f.now.Add(24 * time.Hour), Models: models}
}

func (f *fixture) share(lender, providerID string, grantee granteeRef, mode string, t shareTerms) share {
	f.t.Helper()
	sh, err := f.s.createShare(f.ctx, lender, shareCreate{ProviderID: providerID, Grantee: grantee, ApprovalMode: mode, Terms: t})
	if err != nil {
		f.t.Fatalf("CreateShare: %v", err)
	}
	return sh
}

func toUser(id string) granteeRef  { return granteeRef{Type: granteeTypeUser, ID: id} }
func toGroup(id string) granteeRef { return granteeRef{Type: granteeTypeGroup, ID: id} }

func (f *fixture) notifications(user, kind string) int {
	f.t.Helper()
	var n int
	if err := f.pool.QueryRow(f.ctx, `SELECT count(*) FROM notifications WHERE user_id = $1 AND kind = $2`,
		user, kind).Scan(&n); err != nil {
		f.t.Fatal(err)
	}
	return n
}

// notices is the user's notifications about subjectID, as "title: body", oldest first; kind "" is any kind.
func (f *fixture) notices(user, subjectID, kind string) string {
	f.t.Helper()
	var got string
	if err := f.pool.QueryRow(f.ctx, `SELECT COALESCE(string_agg(title || ': ' || body, ' | ' ORDER BY created_at, id), '')
		FROM notifications WHERE user_id = $1 AND subject_id = $2 AND ($3 = '' OR kind = $3)`, user, subjectID, kind).Scan(&got); err != nil {
		f.t.Fatal(err)
	}
	return got
}

func (f *fixture) shareStatus(id string) string {
	f.t.Helper()
	var st string
	if err := f.pool.QueryRow(f.ctx, `SELECT status FROM shares WHERE id = $1`, id).Scan(&st); err != nil {
		f.t.Fatal(err)
	}
	return st
}

func (f *fixture) stoppedCalls() [][]string {
	f.mu.Lock()
	defer f.mu.Unlock()
	return append([][]string(nil), f.stopped...)
}

func (f *fixture) stopReason(shareID string) error {
	f.mu.Lock()
	defer f.mu.Unlock()
	return f.stopReasons[shareID]
}

func wantErr(t *testing.T, err, want error) {
	t.Helper()
	if !errors.Is(err, want) {
		t.Fatalf("err = %v, want %v", err, want)
	}
}

func wantFields(t *testing.T, err error, fields ...string) {
	t.Helper()
	var v *validationError
	if !errors.As(err, &v) {
		t.Fatalf("err = %v, want *ValidationError on %v", err, fields)
	}
	for _, field := range fields {
		if _, ok := v.Fields[field]; !ok {
			t.Fatalf("fields = %v, want %q", v.Fields, field)
		}
	}
}
