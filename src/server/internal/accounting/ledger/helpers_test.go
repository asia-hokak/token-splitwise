package ledger_test

import (
	"context"
	"errors"
	"strconv"
	"testing"
	"time"

	"github.com/jackc/pgx/v5"
	"github.com/jackc/pgx/v5/pgxpool"

	"github.com/asia-hokak/token-splitwise/server/internal/accounting"
	"github.com/asia-hokak/token-splitwise/server/internal/accounting/ledger"
	"github.com/asia-hokak/token-splitwise/server/internal/management/api"
	"github.com/asia-hokak/token-splitwise/server/internal/storage"
	"github.com/asia-hokak/token-splitwise/server/internal/storage/storagetest"
)

var afterSeed = time.Date(2026, 12, 5, 12, 0, 0, 0, time.UTC)

const opusInputNano = 4000 // Claude Opus 5.5: $4 per million input tokens

type fixture struct {
	t    *testing.T
	ctx  context.Context
	pool *pgxpool.Pool
	svc  *ledger.Service
	seq  int
}

func newFixture(t *testing.T) *fixture {
	t.Helper()
	pool := storagetest.NewDB(t)
	ctx := context.Background()
	if err := ledger.LoadRateCards(ctx, pool, accounting.AnthropicRateCards()); err != nil {
		t.Fatalf("load rate cards: %v", err)
	}
	return &fixture{t: t, ctx: ctx, pool: pool, svc: ledger.New(pool)}
}

func (f *fixture) id(sql string, args ...any) string {
	f.t.Helper()
	var id string
	if err := f.pool.QueryRow(f.ctx, sql, args...).Scan(&id); err != nil {
		f.t.Fatalf("%s: %v", sql, err)
	}
	return id
}

func (f *fixture) count(sql string, args ...any) int {
	f.t.Helper()
	var n int
	if err := f.pool.QueryRow(f.ctx, sql, args...).Scan(&n); err != nil {
		f.t.Fatalf("%s: %v", sql, err)
	}
	return n
}

func (f *fixture) user(handle string) string {
	return f.id(`INSERT INTO users (handle, display_name, password_hash) VALUES ($1, $1, 'x') RETURNING id`, handle)
}

func (f *fixture) friends(a, b string) {
	f.t.Helper()
	if _, err := f.pool.Exec(f.ctx, `INSERT INTO friendships (user_a, user_b)
		VALUES (least($1::uuid, $2::uuid), greatest($1::uuid, $2::uuid))`, a, b); err != nil {
		f.t.Fatal(err)
	}
}

func (f *fixture) group(name string, owner string, members ...string) string {
	f.t.Helper()
	g := f.id(`INSERT INTO groups (name) VALUES ($1) RETURNING id`, name)
	if _, err := f.pool.Exec(f.ctx, `INSERT INTO group_members (group_id, user_id, role) VALUES ($1, $2, 'owner')`, g, owner); err != nil {
		f.t.Fatal(err)
	}
	for _, m := range members {
		if _, err := f.pool.Exec(f.ctx, `INSERT INTO group_members (group_id, user_id, role) VALUES ($1, $2, 'member')`, g, m); err != nil {
			f.t.Fatal(err)
		}
	}
	return g
}

func (f *fixture) provider(owner, kind string) string {
	baseURL := any(nil)
	if kind == "openai_compatible" {
		baseURL = "https://llm.example.test/v1"
	}
	return f.id(`INSERT INTO providers (owner_id, kind, display_name, base_url, credential_ciphertext,
			credential_nonce, credential_key_version)
		VALUES ($1, $2, 'p', $3, '\x01', '\x01', 1) RETURNING id`, owner, kind, baseURL)
}

func (f *fixture) share(provider, lender, granteeUser, groupID string) string {
	var user, group any
	if groupID != "" {
		group = groupID
	} else {
		user = granteeUser
	}
	return f.id(`INSERT INTO shares (provider_id, lender_id, grantee_user_id, grantee_group_id,
			approval_mode, status, ends_at)
		VALUES ($1, $2, $3, $4, 'auto', 'active', now() + interval '1 day') RETURNING id`,
		provider, lender, user, group)
}

func (f *fixture) usage(provider, shareID, borrower, lender, groupID string, inputTokens int64) ledger.UsageInput {
	f.seq++
	return ledger.UsageInput{
		RequestID:    "req-" + strconv.Itoa(f.seq),
		OccurredAt:   afterSeed,
		ShareID:      shareID,
		ProviderID:   provider,
		ProviderKind: "anthropic",
		Model:        "claude-opus-5-5",
		BorrowerID:   borrower,
		LenderID:     lender,
		GroupID:      groupID,
		Usage:        &accounting.TokenUsage{Input: inputTokens},
		Outcome:      "completed",
	}
}

type recorded struct {
	id      string
	cost    *accounting.Money
	created bool
}

func (f *fixture) record(in ledger.UsageInput) recorded {
	f.t.Helper()
	var r recorded
	err := storage.WithTx(f.ctx, f.pool, func(tx pgx.Tx) error {
		var err error
		r.id, r.cost, r.created, err = f.svc.RecordUsage(f.ctx, tx, in)
		return err
	})
	if err != nil {
		f.t.Fatalf("record usage: %v", err)
	}
	return r
}

func (f *fixture) ledgerRows() int { return f.count(`SELECT count(*) FROM ledger_entries`) }

func (f *fixture) balances(user string) ledger.BalanceSummary {
	f.t.Helper()
	b, err := f.svc.Balances(f.ctx, user)
	if err != nil {
		f.t.Fatalf("balances: %v", err)
	}
	return b
}

func net(b ledger.BalanceSummary, counterparty string) int64 {
	for _, e := range b.Entries {
		if e.Counterparty.ID == counterparty {
			return e.Net.Nanos()
		}
	}
	return 0
}

func wantErr(t *testing.T, err, target error) {
	t.Helper()
	if !errors.Is(err, target) {
		t.Fatalf("err = %v, want %v", err, target)
	}
}

func wantValidation(t *testing.T, err error, field string) {
	t.Helper()
	var v *api.ValidationError
	if !errors.As(err, &v) {
		t.Fatalf("err = %v, want a validation error on %q", err, field)
	}
	if _, ok := v.Fields[field]; !ok {
		t.Fatalf("validation fields = %v, want %q", v.Fields, field)
	}
}
