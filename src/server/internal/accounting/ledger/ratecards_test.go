package ledger_test

import (
	"context"
	"maps"
	"strings"
	"testing"
	"time"

	"github.com/asia-hokak/token-splitwise/server/internal/accounting"
	"github.com/asia-hokak/token-splitwise/server/internal/accounting/ledger"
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
			rc, err := ledger.LoadRateCards(ctx, pool, tt.cards)
			if err == nil || !strings.Contains(err.Error(), tt.want) {
				t.Fatalf("err = %v, want it to mention %q", err, tt.want)
			}
			if rc != nil {
				t.Fatal("got rate cards with an error")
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

func TestLoadRateCardsReloadIsNoOpAndRowsReproducePrices(t *testing.T) {
	pool := storagetest.NewDB(t)
	ctx := context.Background()
	cards := accounting.AnthropicRateCards()

	first, err := ledger.LoadRateCards(ctx, pool, cards)
	if err != nil {
		t.Fatal(err)
	}
	second, err := ledger.LoadRateCards(ctx, pool, accounting.AnthropicRateCards())
	if err != nil {
		t.Fatalf("reload identical cards: %v", err)
	}
	var n int
	if err := pool.QueryRow(ctx, `SELECT count(*) FROM rate_cards`).Scan(&n); err != nil {
		t.Fatal(err)
	}
	if n != len(cards) {
		t.Fatalf("rate_cards rows = %d, want %d", n, len(cards))
	}

	for _, c := range cards {
		_, id1, ok1 := first.Select("anthropic", c.Model, afterSeed)
		_, id2, ok2 := second.Select("anthropic", c.Model, afterSeed)
		if !ok1 || !ok2 || id1 == "" || id1 != id2 {
			t.Fatalf("%s: ids %q (%v) and %q (%v), want the same stored id", c.Model, id1, ok1, id2, ok2)
		}

		var input, output int64
		var cacheRead, cacheWrite, reasoning *int64
		var other map[string]int64
		err := pool.QueryRow(ctx, `SELECT input_nano_per_mtok, output_nano_per_mtok, cache_read_nano_per_mtok,
				cache_write_nano_per_mtok, reasoning_nano_per_mtok, other_nano_per_mtok
			FROM rate_cards WHERE id = $1`, id1).Scan(&input, &output, &cacheRead, &cacheWrite, &reasoning, &other)
		if err != nil {
			t.Fatal(err)
		}
		r := c.RatesPerMillion
		if input != r[accounting.CategoryInput] || output != r[accounting.CategoryOutput] ||
			*cacheRead != r[accounting.CategoryCacheRead] || *cacheWrite != r[accounting.CategoryCacheWrite] ||
			reasoning == nil || *reasoning != output || !maps.Equal(other, c.OtherRatesPerMillion) {
			t.Fatalf("%s: stored row does not match the card", c.Model)
		}
	}
}

func TestLoadRateCardsRejectsChangedRatesUnderAStoredVersion(t *testing.T) {
	pool := storagetest.NewDB(t)
	ctx := context.Background()
	t0 := time.Date(2026, 1, 1, 0, 0, 0, 0, time.UTC)
	if _, err := ledger.LoadRateCards(ctx, pool, []accounting.RateCard{testCard("m", "v1", t0)}); err != nil {
		t.Fatal(err)
	}

	changed := testCard("m", "v1", t0)
	changed.RatesPerMillion[accounting.CategoryOutput]++
	changedOther := testCard("m", "v1", t0)
	changedOther.OtherRatesPerMillion = map[string]int64{"web_search_requests": 1}
	for name, card := range map[string]accounting.RateCard{"category rate": changed, "other rate": changedOther} {
		t.Run(name, func(t *testing.T) {
			_, err := ledger.LoadRateCards(ctx, pool, []accounting.RateCard{testCard("n", "v1", t0), card})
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

func TestSelectMatchesKindAndModelExactly(t *testing.T) {
	f := newFixture(t)
	if _, _, ok := f.rc.Select("anthropic", "claude-opus-5-5", afterSeed); !ok {
		t.Fatal("no card for anthropic claude-opus-5-5")
	}
	for _, tc := range []struct{ kind, model string }{
		{"openai_compatible", "claude-opus-5-5"},
		{"anthropic", "claude-opus-5-5-latest"},
		{"anthropic", "Claude-Opus-5-5"},
	} {
		if card, id, ok := f.rc.Select(tc.kind, tc.model, afterSeed); ok || card != nil || id != "" {
			t.Errorf("Select(%q, %q) found a card", tc.kind, tc.model)
		}
	}
	if _, _, ok := f.rc.Select("anthropic", "claude-opus-5-5", afterSeed.AddDate(0, 0, -30)); ok {
		t.Error("found a card before its effective time")
	}
}
