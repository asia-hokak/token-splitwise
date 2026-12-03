package ledger_test

import (
	"context"
	"errors"
	"maps"
	"slices"
	"sync"
	"testing"
	"time"

	"github.com/jackc/pgx/v5"

	"github.com/asia-hokak/token-splitwise/server/internal/accounting"
	"github.com/asia-hokak/token-splitwise/server/internal/accounting/ledger"
	"github.com/asia-hokak/token-splitwise/server/internal/management/api"
	"github.com/asia-hokak/token-splitwise/server/internal/storage"
)

func TestRecordUsagePricesAnthropicExactlyAndPostsTheCost(t *testing.T) {
	f := newFixture(t)
	borrower, lender := f.user("borrower"), f.user("lender")
	provider := f.provider(lender, "anthropic")
	share := f.share(provider, lender, borrower, "")

	in := f.usage(provider, share, borrower, lender, "", 0)
	in.Usage = &accounting.TokenUsage{
		Input: 1234, Output: 567, CacheRead: 8901, CacheWrite: 2345,
		Other: map[string]int64{accounting.OtherCacheWrite1h: 6789, accounting.OtherWebSearchRequests: 3},
	}
	// Opus 5.5 nano-USD per token: input 4000, output 20000, cache read 200, 5m write 5000,
	// 1h write 8000; web search 10,000,000 per request. Sum: 114,093,200 ($0.1140932).
	const want = 114_093_200
	got := f.record(in)
	if !got.created || got.cost == nil || got.cost.Nanos() != want {
		t.Fatalf("record = %+v, want created with cost %d", got, want)
	}

	var debtor, creditor string
	var amount int64
	var group *string
	err := f.pool.QueryRow(f.ctx, `SELECT debtor_id, creditor_id, amount_nano, group_id
		FROM ledger_entries WHERE usage_event_id = $1 AND kind = 'usage'`, got.id).Scan(&debtor, &creditor, &amount, &group)
	if err != nil {
		t.Fatalf("ledger entry: %v", err)
	}
	if debtor != borrower || creditor != lender || amount != want || group != nil {
		t.Fatalf("ledger entry = %s owes %s %d (group %v)", debtor, creditor, amount, group)
	}

	t.Run("replay posts nothing and returns the stored event", func(t *testing.T) {
		replay := in
		replay.Usage = nil
		again := f.record(replay)
		if again.created || again.id != got.id || again.cost == nil || again.cost.Nanos() != want {
			t.Fatalf("replay = %+v, want id %s cost %d not created", again, got.id, want)
		}
		if n := f.count(`SELECT count(*) FROM usage_events`); n != 1 {
			t.Fatalf("usage events = %d, want 1", n)
		}
		if n := f.ledgerRows(); n != 1 {
			t.Fatalf("ledger rows = %d, want 1", n)
		}
	})

	t.Run("listed with tokens, cost and pricing", func(t *testing.T) {
		events, err := f.svc.Usage(f.ctx, borrower, ledger.UsageFilter{}, api.PageParams{Limit: 10})
		if err != nil || len(events) != 1 {
			t.Fatalf("usage = %v, %v", events, err)
		}
		e := events[0]
		card := accounting.AnthropicRateCards()[0]
		if e.ID != got.id || e.Resolution != accounting.Resolved || e.Cost == nil || e.Cost.Nanos() != want ||
			e.Pricing == nil || e.Pricing.Source != card.Source || e.Pricing.Version != card.Version ||
			e.Tokens == nil || e.Tokens.Input != 1234 || e.Tokens.CacheWrite != 2345 ||
			!maps.Equal(e.Tokens.Other, in.Usage.Other) || e.OwnResource || e.ShareID != share ||
			e.Borrower.ID != borrower || e.Lender.Handle != "lender" || e.Outcome != "completed" ||
			!e.OccurredAt.Equal(afterSeed) {
			t.Fatalf("event = %+v", e)
		}
	})
}

func TestRecordUsageOwnResourceCreatesNoDebt(t *testing.T) {
	f := newFixture(t)
	owner := f.user("owner")
	provider := f.provider(owner, "anthropic")

	got := f.record(f.usage(provider, "", owner, owner, "", 1000))
	if got.cost == nil || got.cost.Nanos() != 1000*opusInputNano {
		t.Fatalf("own-resource cost = %v, want it valued", got.cost)
	}
	if n := f.ledgerRows(); n != 0 {
		t.Fatalf("ledger rows = %d, want 0", n)
	}
	unknown := f.usage(provider, "", owner, owner, "", 0)
	unknown.Usage = nil
	if got := f.record(unknown); got.cost != nil {
		t.Fatalf("own-resource usage without usage has cost %v", got.cost)
	}
	if b := f.balances(owner); len(b.Entries) != 0 || b.UnresolvedCount != 0 {
		t.Fatalf("balances = %+v, want empty", b)
	}

	withShare := f.usage(provider, f.share(provider, owner, f.user("other"), ""), owner, owner, "", 1)
	err := storage.WithTx(f.ctx, f.pool, func(tx pgx.Tx) error {
		_, _, _, err := f.svc.RecordUsage(f.ctx, tx, withShare)
		return err
	})
	if err == nil {
		t.Fatal("own-resource usage with a share was recorded")
	}
}

func TestRecordUsageUnresolvedIsNeverZero(t *testing.T) {
	f := newFixture(t)
	borrower, lender := f.user("borrower"), f.user("lender")
	anthropic := f.provider(lender, "anthropic")
	anthropicShare := f.share(anthropic, lender, borrower, "")
	compatible := f.provider(lender, "openai_compatible")
	compatibleShare := f.share(compatible, lender, borrower, "")

	noUsage := f.usage(anthropic, anthropicShare, borrower, lender, "", 0)
	noUsage.Usage = nil
	inconsistent := f.usage(anthropic, anthropicShare, borrower, lender, "", 1000)
	inconsistent.Usage.Output = -5
	alias := f.usage(anthropic, anthropicShare, borrower, lender, "", 1000)
	alias.Model = "claude-opus-5-5-latest"
	unmodelled := f.usage(anthropic, anthropicShare, borrower, lender, "", 1000)
	unmodelled.UnmodelledPricing = true
	otherKind := f.usage(compatible, compatibleShare, borrower, lender, "", 1000)
	otherKind.ProviderKind = "openai_compatible"
	beforeCards := f.usage(anthropic, anthropicShare, borrower, lender, "", 1000)
	beforeCards.OccurredAt = afterSeed.AddDate(0, -1, 0)
	unpricedUnit := f.usage(anthropic, anthropicShare, borrower, lender, "", 1000)
	unpricedUnit.Usage.Other = map[string]int64{"code_execution_hours": 1}

	tests := []struct {
		name string
		in   ledger.UsageInput
		want accounting.Resolution
	}{
		{"no usage", noUsage, accounting.UnresolvedUsage},
		{"inconsistent counts", inconsistent, accounting.UnresolvedUsage},
		{"model alias", alias, accounting.UnresolvedPricing},
		{"unmodelled pricing", unmodelled, accounting.UnresolvedPricing},
		{"openai_compatible serving an anthropic model", otherKind, accounting.UnresolvedPricing},
		{"before any card", beforeCards, accounting.UnresolvedPricing},
		{"unpriced other unit", unpricedUnit, accounting.UnresolvedPricing},
	}
	for _, tt := range tests {
		t.Run(tt.name, func(t *testing.T) {
			got := f.record(tt.in)
			if !got.created || got.cost != nil {
				t.Fatalf("record = %+v, want created without cost", got)
			}
			var resolution string
			var rateCard *string
			var tokens int
			err := f.pool.QueryRow(f.ctx, `SELECT resolution, rate_card_id,
					num_nonnulls(input_tokens, output_tokens, cache_read_tokens, cache_write_tokens, reasoning_tokens)
				FROM usage_events WHERE id = $1`, got.id).Scan(&resolution, &rateCard, &tokens)
			if err != nil {
				t.Fatal(err)
			}
			wantTokens := 5
			if tt.want == accounting.UnresolvedUsage {
				wantTokens = 0
			}
			if resolution != string(tt.want) || rateCard != nil || tokens != wantTokens {
				t.Fatalf("stored resolution %s, rate card %v, %d token columns; want %s, none, %d",
					resolution, rateCard, tokens, tt.want, wantTokens)
			}
		})
	}

	if n := f.ledgerRows(); n != 0 {
		t.Fatalf("ledger rows = %d, want 0", n)
	}
	for _, u := range []string{borrower, lender} {
		if b := f.balances(u); b.UnresolvedCount != int64(len(tests)) || len(b.Entries) != 0 || b.Total.Nanos() != 0 {
			t.Fatalf("balances = %+v, want %d unresolved and no entries", b, len(tests))
		}
	}

	events, err := f.svc.Usage(f.ctx, borrower, ledger.UsageFilter{}, api.PageParams{Limit: 100})
	if err != nil {
		t.Fatal(err)
	}
	for _, e := range events {
		if e.Cost != nil || e.Pricing != nil || (e.Resolution == accounting.UnresolvedUsage) != (e.Tokens == nil) {
			t.Fatalf("listed unresolved event = %+v", e)
		}
	}
}

func TestRecordUsageZeroCostPostsNothing(t *testing.T) {
	f := newFixture(t)
	borrower, lender := f.user("borrower"), f.user("lender")
	provider := f.provider(lender, "anthropic")
	got := f.record(f.usage(provider, f.share(provider, lender, borrower, ""), borrower, lender, "", 0))
	if got.cost == nil || got.cost.Nanos() != 0 {
		t.Fatalf("cost = %v, want resolved 0", got.cost)
	}
	if n := f.ledgerRows(); n != 0 {
		t.Fatalf("ledger rows = %d, want 0", n)
	}
}

func TestUsageFilters(t *testing.T) {
	f := newFixture(t)
	a, b := f.user("alice"), f.user("bob")
	pa, pb := f.provider(a, "anthropic"), f.provider(b, "anthropic")
	aToB := f.share(pa, a, b, "")
	bToA := f.share(pb, b, a, "")

	early := f.usage(pa, aToB, b, a, "", 1)
	early.OccurredAt = afterSeed
	late := f.usage(pb, bToA, a, b, "", 1)
	late.OccurredAt = afterSeed.Add(time.Hour)
	own := f.usage(pa, "", a, a, "", 1)
	own.OccurredAt = afterSeed.Add(2 * time.Hour)
	ids := map[string]string{"early": f.record(early).id, "late": f.record(late).id, "own": f.record(own).id}

	list := func(filter ledger.UsageFilter) []string {
		t.Helper()
		events, err := f.svc.Usage(f.ctx, a, filter, api.PageParams{Limit: 10})
		if err != nil {
			t.Fatal(err)
		}
		var out []string
		for _, e := range events {
			for name, id := range ids {
				if id == e.ID {
					out = append(out, name)
				}
			}
		}
		return out
	}
	tests := []struct {
		name   string
		filter ledger.UsageFilter
		want   []string
	}{
		{"any, newest first", ledger.UsageFilter{}, []string{"own", "late", "early"}},
		{"borrower", ledger.UsageFilter{Role: "borrower"}, []string{"own", "late"}},
		{"lender", ledger.UsageFilter{Role: "lender"}, []string{"own", "early"}},
		{"share", ledger.UsageFilter{ShareID: bToA}, []string{"late"}},
		{"since inclusive", ledger.UsageFilter{Since: afterSeed.Add(time.Hour)}, []string{"own", "late"}},
		{"until exclusive", ledger.UsageFilter{Until: afterSeed.Add(time.Hour)}, []string{"early"}},
	}
	for _, tt := range tests {
		t.Run(tt.name, func(t *testing.T) {
			if got := list(tt.filter); !slices.Equal(got, tt.want) {
				t.Fatalf("got %v, want %v", got, tt.want)
			}
		})
	}

	c := f.user("carol")
	events, err := f.svc.Usage(f.ctx, c, ledger.UsageFilter{ShareID: aToB}, api.PageParams{Limit: 10})
	if err != nil || len(events) != 0 {
		t.Fatalf("carol sees %v, %v", events, err)
	}

	_, err = f.svc.Usage(f.ctx, a, ledger.UsageFilter{Role: "owner"}, api.PageParams{Limit: 10})
	wantValidation(t, err, "role")
	_, err = f.svc.Usage(f.ctx, a, ledger.UsageFilter{ShareID: "not-an-id"}, api.PageParams{Limit: 10})
	wantValidation(t, err, "share_id")
	_, err = f.svc.Usage(f.ctx, a, ledger.UsageFilter{Since: afterSeed, Until: afterSeed}, api.PageParams{Limit: 10})
	wantValidation(t, err, "until")
}

func TestRecordUsageWithoutUsagePersistsUnresolvedAndIsNeverZero(t *testing.T) {
	f := newFixture(t)
	borrower, lender := f.user("borrower"), f.user("lender")
	provider := f.provider(lender, "anthropic")
	share := f.share(provider, lender, borrower, "")
	f.record(f.usage(provider, share, borrower, lender, "", 1000))
	before := f.balances(borrower)

	in := f.usage(provider, share, borrower, lender, "", 0)
	in.Usage = nil
	got := f.record(in)
	if !got.created || got.cost != nil {
		t.Fatalf("record = %+v, want created without cost", got)
	}
	var resolution string
	var set int
	if err := f.pool.QueryRow(f.ctx, `SELECT resolution, num_nonnulls(input_tokens, output_tokens,
			cache_read_tokens, cache_write_tokens, reasoning_tokens, other_tokens, cost_nano, rate_card_id)
		FROM usage_events WHERE id = $1`, got.id).Scan(&resolution, &set); err != nil {
		t.Fatal(err)
	}
	if resolution != "unresolved_usage" || set != 0 {
		t.Fatalf("stored %s with %d token/cost/card columns set, want unresolved_usage with none", resolution, set)
	}
	if n := f.count(`SELECT count(*) FROM ledger_entries WHERE usage_event_id = $1`, got.id); n != 0 {
		t.Fatalf("ledger entries for the event = %d, want 0", n)
	}

	after := f.balances(borrower)
	if after.UnresolvedCount != before.UnresolvedCount+1 {
		t.Fatalf("unresolved_count %d -> %d, want +1", before.UnresolvedCount, after.UnresolvedCount)
	}
	if !slices.Equal(entries(after), entries(before)) || after.Total != before.Total ||
		after.YouOwe != before.YouOwe || after.YouAreOwed != before.YouAreOwed {
		t.Fatalf("balances moved: %+v -> %+v", before, after)
	}
}

func TestRecordUsageConcurrentlyOnOneShare(t *testing.T) {
	f := newFixture(t)
	borrower, lender := f.user("borrower"), f.user("lender")
	provider := f.provider(lender, "anthropic")
	share := f.share(provider, lender, borrower, "")

	const n = 30
	inputs := make([]ledger.UsageInput, n)
	var wantDebt int64
	for i := range inputs {
		inputs[i] = f.usage(provider, share, borrower, lender, "", int64(100+i))
		wantDebt += int64(100+i) * opusInputNano
	}
	ids := make([]string, n)
	errs := make([]error, n)
	var wg sync.WaitGroup
	for i := range n {
		wg.Go(func() {
			errs[i] = storage.WithTx(f.ctx, f.pool, func(tx pgx.Tx) error {
				var err error
				ids[i], _, _, err = f.svc.RecordUsage(f.ctx, tx, inputs[i])
				return err
			})
		})
	}
	wg.Wait()
	for _, err := range errs {
		if err != nil {
			t.Fatal(err)
		}
	}
	if distinct := len(slices.Compact(slices.Sorted(slices.Values(ids)))); distinct != n {
		t.Fatalf("%d distinct events, want %d", distinct, n)
	}
	if got := f.count(`SELECT count(*) FROM ledger_entries WHERE kind = 'usage'`); got != n {
		t.Fatalf("ledger entries = %d, want %d", got, n)
	}
	if got := net(f.balances(borrower), lender); got != -wantDebt {
		t.Fatalf("borrower's net = %d, want %d", got, -wantDebt)
	}
}

// The proxy's recorder interface; RecordUsage must keep satisfying it.
type usageRecorder interface {
	RecordUsage(ctx context.Context, tx pgx.Tx, in ledger.UsageInput) (eventID string, cost *accounting.Money, created bool, err error)
}

func TestRecordUsageWritesOnlyThroughTheCallersTx(t *testing.T) {
	f := newFixture(t)
	borrower, lender := f.user("borrower"), f.user("lender")
	provider := f.provider(lender, "anthropic")
	var rec usageRecorder = f.svc
	errSettle := errors.New("settle failed")

	in := f.usage(provider, f.share(provider, lender, borrower, ""), borrower, lender, "", 1000)
	err := storage.WithTx(f.ctx, f.pool, func(tx pgx.Tx) error {
		if _, cost, _, err := rec.RecordUsage(f.ctx, tx, in); err != nil || cost == nil {
			t.Fatalf("record = %v, %v", cost, err)
		}
		return errSettle
	})
	wantErr(t, err, errSettle)
	if n := f.count(`SELECT count(*) FROM usage_events`) + f.ledgerRows(); n != 0 {
		t.Fatalf("%d usage or ledger rows survived the rollback", n)
	}
}
