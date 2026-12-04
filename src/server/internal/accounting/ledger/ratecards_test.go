package ledger_test

import (
	"context"
	"strings"
	"testing"
	"time"

	"github.com/asia-hokak/token-splitwise/server/internal/accounting"
	"github.com/asia-hokak/token-splitwise/server/internal/accounting/ledger"
	"github.com/asia-hokak/token-splitwise/server/internal/management/api"
	"github.com/asia-hokak/token-splitwise/server/internal/storage/storagetest"
)

func testCard(model, version string, from time.Time) accounting.RateCard {
	return accounting.RateCard{
		ProviderKind:  "openai_compatible",
		Model:         model,
		Source:        "https://example.test/pricing",
		Version:       version,
		EffectiveFrom: from,
		RatesPerMillion: map[accounting.Category]int64{
			accounting.CategoryInput:  1_000_000_000,
			accounting.CategoryOutput: 2_000_000_000,
		},
	}
}

func TestLoadRateCardsRejectsInvalidInputAndStoresNothing(t *testing.T) {
	pool := storagetest.NewDB(t)
	ctx := context.Background()
	t0 := time.Date(2026, 1, 1, 0, 0, 0, 0, time.UTC)

	noInput := testCard("m", "v1", t0)
	delete(noInput.RatesPerMillion, accounting.CategoryInput)
	tooPrecise := testCard("m", "v1", t0.Add(time.Nanosecond))

	tests := []struct {
		name  string
		cards []accounting.RateCard
		want  string
	}{
		{"same version", []accounting.RateCard{testCard("m", "v1", t0), testCard("m", "v1", t0.Add(time.Hour))}, "duplicate"},
		{"same effective time", []accounting.RateCard{testCard("m", "v1", t0), testCard("m", "v2", t0)}, "same time"},
		{"invalid card", []accounting.RateCard{{ProviderKind: "openai_compatible", Model: "m"}}, "empty source"},
		{"no input rate", []accounting.RateCard{noInput}, "input rate is required"},
		{"sub-microsecond time", []accounting.RateCard{tooPrecise}, "sub-microsecond"},
	}
	for _, tt := range tests {
		t.Run(tt.name, func(t *testing.T) {
			err := ledger.LoadRateCards(ctx, pool, tt.cards)
			if err == nil || !strings.Contains(err.Error(), tt.want) {
				t.Fatalf("err = %v, want it to mention %q", err, tt.want)
			}
		})
	}
	var n int
	if err := pool.QueryRow(ctx, `SELECT count(*) FROM rate_cards`).Scan(&n); err != nil {
		t.Fatal(err)
	}
	if n != 0 {
		t.Fatalf("rate_cards rows = %d, want 0", n)
	}
}

func TestLoadRateCardsReloadIsNoOpAndStoredCardsPriceLikeTheSeed(t *testing.T) {
	pool := storagetest.NewDB(t)
	ctx := context.Background()
	cards := accounting.SeedRateCards()
	for range 2 {
		if err := ledger.LoadRateCards(ctx, pool, accounting.SeedRateCards()); err != nil {
			t.Fatal(err)
		}
	}
	var n int
	if err := pool.QueryRow(ctx, `SELECT count(*) FROM rate_cards`).Scan(&n); err != nil {
		t.Fatal(err)
	}
	if n != len(cards) {
		t.Fatalf("rate_cards rows = %d, want %d", n, len(cards))
	}

	usages := []accounting.TokenUsage{
		{Input: 7, Output: 11, Reasoning: 19},
		{Input: 7, Output: 11, CacheRead: 13, CacheWrite: 17, Reasoning: 19, Other: map[string]int64{
			accounting.OtherCacheWrite1h: 23, accounting.OtherCacheWrite30m: 29, accounting.OtherCacheWrite12h: 31,
			accounting.OtherWebSearchRequests: 2}},
		{Input: 300_000, Output: 11}, // past every seeded prompt bound
	}
	for _, c := range cards {
		stored, id, err := ledger.LookupRateCard(ctx, pool, c.ProviderKind, c.Model, c.EffectiveFrom)
		if err != nil || stored == nil || id == "" {
			t.Fatalf("%s %s: lookup = %v, %q, %v", c.ProviderKind, c.Model, stored, id, err)
		}
		for i, u := range usages {
			want, got := accounting.Price(&u, &c), accounting.Price(&u, stored)
			sameCost := (want.Cost == nil) == (got.Cost == nil) && (want.Cost == nil || *got.Cost == *want.Cost)
			if (i != 1 && want.Cost == nil) || !sameCost || got.Resolution != want.Resolution || got.Tier != want.Tier ||
				got.Source != c.Source || got.Version != c.Version {
				t.Fatalf("%s %s, usage %d: stored card prices %+v, seed card %+v", c.ProviderKind, c.Model, i, got, want)
			}
		}
	}
}

// Google: "$0.75 through December 31, 2026. $1.50 starting January 1, 2027."
func TestSeededGemini38FlashDoublesOn20270101(t *testing.T) {
	pool := storagetest.NewDB(t)
	ctx := context.Background()
	if err := ledger.LoadRateCards(ctx, pool, accounting.SeedRateCards()); err != nil {
		t.Fatal(err)
	}
	for _, tt := range []struct {
		at    time.Time
		input string
	}{
		{time.Date(2026, 12, 31, 23, 59, 59, 999_999_000, time.UTC), "0.75"},
		{time.Date(2027, 1, 1, 0, 0, 0, 0, time.UTC), "1.5"},
	} {
		card, _, err := ledger.LookupRateCard(ctx, pool, "github_copilot", "gemini-3.8-flash", tt.at)
		if err != nil || card == nil {
			t.Fatalf("at %s: lookup = %v, %v", tt.at, card, err)
		}
		if got := accounting.FromNanos(card.RatesPerMillion[accounting.CategoryInput]).String(); got != tt.input {
			t.Errorf("at %s: input %s per M (%s), want %s", tt.at, got, card.Version, tt.input)
		}
	}
}

func TestLoadRateCardsRejectsChangedRatesUnderAStoredVersion(t *testing.T) {
	pool := storagetest.NewDB(t)
	ctx := context.Background()
	t0 := time.Date(2026, 1, 1, 0, 0, 0, 0, time.UTC)
	if err := ledger.LoadRateCards(ctx, pool, []accounting.RateCard{testCard("m", "v1", t0)}); err != nil {
		t.Fatal(err)
	}

	changed := testCard("m", "v1", t0)
	changed.RatesPerMillion[accounting.CategoryOutput]++
	changedOther := testCard("m", "v1", t0)
	changedOther.OtherRatesPerMillion = map[string]int64{"web_search_requests": 1}
	for name, card := range map[string]accounting.RateCard{"category rate": changed, "other rate": changedOther} {
		t.Run(name, func(t *testing.T) {
			err := ledger.LoadRateCards(ctx, pool, []accounting.RateCard{testCard("n", "v1", t0), card})
			if err == nil || !strings.Contains(err.Error(), "immutable") {
				t.Fatalf("err = %v, want a published-version error", err)
			}
		})
	}
	var n int
	if err := pool.QueryRow(ctx, `SELECT count(*) FROM rate_cards`).Scan(&n); err != nil {
		t.Fatal(err)
	}
	if n != 1 {
		t.Fatalf("rate_cards rows = %d, want 1", n)
	}
}

func TestLookupRateCardMatchesKindAndModelExactly(t *testing.T) {
	f := newFixture(t)
	lookup := func(kind, model string, at time.Time) *accounting.RateCard {
		t.Helper()
		card, _, err := ledger.LookupRateCard(f.ctx, f.pool, kind, model, at)
		if err != nil {
			t.Fatal(err)
		}
		return card
	}
	if lookup("anthropic", "claude-opus-5-5", afterSeed) == nil {
		t.Fatal("no card for anthropic claude-opus-5-5")
	}
	for _, tc := range []struct{ kind, model string }{
		{"openai_compatible", "claude-opus-5-5"},
		{"anthropic", "claude-opus-5-5-latest"},
		{"anthropic", "Claude-Opus-5-5"},
	} {
		if lookup(tc.kind, tc.model, afterSeed) != nil {
			t.Errorf("lookup(%q, %q) found a card", tc.kind, tc.model)
		}
	}
	if lookup("anthropic", "claude-opus-5-5", afterSeed.AddDate(0, 0, -30)) != nil {
		t.Error("found a card before its effective time")
	}

	t0 := time.Date(2026, 1, 1, 0, 0, 0, 0, time.UTC)
	change := t0.AddDate(0, 6, 0)
	v2 := testCard("m", "v2", change)
	v2.RatesPerMillion[accounting.CategoryInput] = 3_000_000_000
	v2.RatesPerMillion[accounting.CategoryOutput] = 5_000_000_000
	if err := ledger.LoadRateCards(f.ctx, f.pool, []accounting.RateCard{testCard("m", "v1", t0), v2}); err != nil {
		t.Fatal(err)
	}
	usage := &accounting.TokenUsage{Input: 1000, Output: 500}
	type want struct {
		version string
		nanos   int64
	}
	v1Want, v2Want := want{"v1", 2_000_000}, want{"v2", 5_500_000}
	for at, w := range map[time.Time]want{t0: v1Want, change.Add(-time.Microsecond): v1Want, change: v2Want} {
		card := lookup("openai_compatible", "m", at)
		if card == nil || card.Version != w.version {
			t.Errorf("at %s: card %+v, want %s", at, card, w.version)
			continue
		}
		if v := accounting.Price(usage, card); v.Cost == nil || v.Cost.Nanos() != w.nanos {
			t.Errorf("at %s: cost %+v, want %d nano-USD", at, v, w.nanos)
		}
	}
}

// The e2e harness inserts this synthetic card straight into rate_cards after startup.
const syntheticCardSQL = `INSERT INTO rate_cards (
	provider_kind, model, version, source, effective_from,
	input_nano_per_mtok, output_nano_per_mtok,
	cache_read_nano_per_mtok, cache_write_nano_per_mtok, reasoning_nano_per_mtok
) VALUES (
	'openai_compatible', 'ts-mock-priced', 'synthetic-v1', 'synthetic-test-fixture', '2000-01-01T00:00:00Z',
	1000000000, 2000000000,
	500000000, 1250000000, 2000000000
)`

func TestRecordUsagePricesWithACardInsertedAfterStartup(t *testing.T) {
	f := newFixture(t)
	borrower, lender := f.user("borrower"), f.user("lender")
	provider := f.provider(lender, "openai_compatible")
	share := f.share(provider, lender, borrower, "")
	in := f.usage(provider, share, borrower, lender, "", 0)
	in.ProviderKind, in.Model = "openai_compatible", "ts-mock-priced"
	in.Usage = &accounting.TokenUsage{Input: 800, CacheRead: 200, Output: 400, Reasoning: 100}

	before := f.record(in)
	if before.cost != nil {
		t.Fatalf("priced before the card existed: %v", before.cost)
	}
	if _, err := f.pool.Exec(f.ctx, syntheticCardSQL); err != nil {
		t.Fatal(err)
	}
	in.RequestID += "-after"
	after := f.record(in)
	// 800×1000 + 200×500 + 400×2000 + 100×2000 nano-USD
	if after.cost == nil || after.cost.Nanos() != 1_900_000 {
		t.Fatalf("cost = %v, want 1900000 nano-USD", after.cost)
	}
	events, err := f.svc.Usage(f.ctx, borrower, ledger.UsageFilter{}, api.PageParams{Limit: 1})
	if err != nil || len(events) == 0 || events[0].Pricing == nil ||
		*events[0].Pricing != (ledger.Pricing{Source: "synthetic-test-fixture", Version: "synthetic-v1"}) {
		t.Fatalf("newest event = %+v, %v", events, err)
	}
}

func TestLoadRateCardsAcceptsSubscriptionKinds(t *testing.T) {
	pool := storagetest.NewDB(t)
	ctx := context.Background()
	t0 := time.Date(2026, 1, 1, 0, 0, 0, 0, time.UTC)
	for _, kind := range []string{"github_copilot", "chatgpt_codex", "opencode_go"} {
		card := testCard("m", "v1", t0)
		card.ProviderKind = kind
		if err := ledger.LoadRateCards(ctx, pool, []accounting.RateCard{card}); err != nil {
			t.Fatalf("%s: %v", kind, err)
		}
		if got, _, err := ledger.LookupRateCard(ctx, pool, kind, "m", t0); err != nil || got == nil {
			t.Fatalf("%s: lookup = %v, %v", kind, got, err)
		}
	}
}
