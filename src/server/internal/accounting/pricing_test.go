package accounting

import (
	"math"
	"math/rand/v2"
	"strings"
	"testing"
	"time"
)

var jan1 = time.Date(2026, 1, 1, 0, 0, 0, 0, time.UTC)

// testCard prices every category with a distinct rate so a mix-up shows in the total.
func testCard() *RateCard {
	return &RateCard{
		ProviderKind:  "anthropic",
		Model:         "test-model",
		Source:        "https://example.test/pricing",
		Version:       "test-v1",
		EffectiveFrom: jan1,
		RatesPerMillion: map[Category]int64{
			CategoryInput:      3_000_000_000,  // $3.00 / M
			CategoryOutput:     15_000_000_000, // $15.00 / M
			CategoryCacheRead:  300_000_000,    // $0.30 / M
			CategoryCacheWrite: 3_750_000_000,  // $3.75 / M
			CategoryReasoning:  12_000_000_000, // $12.00 / M
		},
		OtherRatesPerMillion: map[string]int64{
			"web_search_requests": 10_000_000_000_000, // $10 per 1,000 = $10,000 / M
		},
	}
}

func mustResolve(t *testing.T, v Valuation) int64 {
	t.Helper()
	if v.Resolution != Resolved || v.Cost == nil {
		t.Fatalf("resolution = %q (%s), cost = %v; want resolved", v.Resolution, v.Reason, v.Cost)
	}
	if v.Cost.Nanos() < 0 {
		t.Fatalf("negative cost %d", v.Cost.Nanos())
	}
	return v.Cost.Nanos()
}

func TestPriceAllFiveCategoriesExactly(t *testing.T) {
	usage := &TokenUsage{Input: 1234, Output: 567, CacheRead: 8901, CacheWrite: 2345, Reasoning: 678}
	// input        1234 × 3_000_000_000  = 3_702_000_000_000
	// output        567 × 15_000_000_000 = 8_505_000_000_000
	// cache_read   8901 × 300_000_000    = 2_670_300_000_000
	// cache_write  2345 × 3_750_000_000  = 8_793_750_000_000
	// reasoning     678 × 12_000_000_000 = 8_136_000_000_000
	// sum                               = 31_807_050_000_000
	// ÷ 1_000_000 = 31_807_050 nano-USD = $0.03180705 (exact, no rounding)
	v := Price(usage, testCard())
	if got := mustResolve(t, v); got != 31_807_050 {
		t.Fatalf("cost = %d nanos, want 31_807_050", got)
	}
	if v.Cost.String() != "0.03180705" {
		t.Fatalf("cost string = %q", v.Cost.String())
	}
	if v.Source != "https://example.test/pricing" || v.Version != "test-v1" || v.Reason != "" {
		t.Fatalf("source/version/reason = %q/%q/%q", v.Source, v.Version, v.Reason)
	}
}

func TestPriceRoundsHalfUpOnce(t *testing.T) {
	tests := []struct {
		name   string
		tokens int64
		rate   int64 // nano-USD per million
		want   int64
	}{
		{"zero usage costs zero", 0, 1, 0},
		{"just below half", 499_999, 1, 0},        // 0.499999 nano
		{"exactly half rounds up", 500_000, 1, 1}, // 0.5
		{"just above half", 500_001, 1, 1},        // 0.500001
		{"below one and a half", 1_499_999, 1, 1},
		{"one and a half rounds up", 1_500_000, 1, 2},
		{"one token at one nano per M", 1, 1, 0},
		{"one token at 500k nano per M", 1, 500_000, 1}, // exactly 0.5
		{"product just below half", 166_666, 3, 0},      // 499_998 / 1e6
		{"product just above half", 166_667, 3, 1},      // 500_001 / 1e6
		{"whole nanos need no rounding", 2_000_000, 7, 14},
	}
	for _, tt := range tests {
		t.Run(tt.name, func(t *testing.T) {
			card := testCard()
			card.RatesPerMillion = map[Category]int64{CategoryInput: tt.rate}
			got := mustResolve(t, Price(&TokenUsage{Input: tt.tokens}, card))
			if got != tt.want {
				t.Fatalf("cost = %d, want %d", got, tt.want)
			}
		})
	}

	// Rounding happens once on the sum, not per category: two halves make one nano,
	// where per-category rounding would give two.
	card := testCard()
	card.RatesPerMillion = map[Category]int64{CategoryInput: 1, CategoryOutput: 1}
	if got := mustResolve(t, Price(&TokenUsage{Input: 500_000, Output: 500_000}, card)); got != 1 {
		t.Fatalf("two halves = %d nanos, want 1", got)
	}
}

func TestPriceCategoriesAreDisjoint(t *testing.T) {
	card := testCard()
	whole := TokenUsage{Input: 1234, Output: 567, CacheRead: 8901, CacheWrite: 2345, Reasoning: 678}
	parts := []TokenUsage{{Input: 1234}, {Output: 567}, {CacheRead: 8901}, {CacheWrite: 2345}, {Reasoning: 678}}

	var sum int64
	for _, p := range parts {
		sum += mustResolve(t, Price(&p, card))
	}
	if got := mustResolve(t, Price(&whole, card)); got != sum {
		t.Fatalf("price(whole) = %d, sum of parts = %d", got, sum)
	}

	// A cache read is billed only at the cache-read rate; input is not charged for it.
	if got := mustResolve(t, Price(&TokenUsage{CacheRead: 1_000_000}, card)); got != 300_000_000 {
		t.Fatalf("1M cache reads = %d, want 300_000_000 (cache-read rate only)", got)
	}

	// With rounding in play the whole may differ from the parts, but only by rounding:
	// each of the 1+5 roundings moves a result by at most half a nano.
	rng := rand.New(rand.NewPCG(1, 2))
	for range 1000 {
		u := TokenUsage{
			Input: rng.Int64N(1 << 30), Output: rng.Int64N(1 << 30), CacheRead: rng.Int64N(1 << 30),
			CacheWrite: rng.Int64N(1 << 30), Reasoning: rng.Int64N(1 << 30),
		}
		total := mustResolve(t, Price(&u, card))
		var partSum int64
		for _, p := range []TokenUsage{{Input: u.Input}, {Output: u.Output}, {CacheRead: u.CacheRead}, {CacheWrite: u.CacheWrite}, {Reasoning: u.Reasoning}} {
			partSum += mustResolve(t, Price(&p, card))
		}
		if d := total - partSum; d < -3 || d > 3 {
			t.Fatalf("usage %+v: whole %d vs parts %d", u, total, partSum)
		}
	}
}

func TestPriceUnresolvedUsage(t *testing.T) {
	tests := []struct {
		name  string
		usage *TokenUsage
		card  *RateCard
	}{
		{"nil usage", nil, testCard()},
		{"nil usage wins over nil card", nil, nil},
		{"negative input", &TokenUsage{Input: -1}, testCard()},
		{"negative reasoning", &TokenUsage{Reasoning: -5}, testCard()},
		{"negative other", &TokenUsage{Other: map[string]int64{"web_search_requests": -1}}, testCard()},
		{"unnamed other", &TokenUsage{Other: map[string]int64{"": 1}}, testCard()},
	}
	for _, tt := range tests {
		t.Run(tt.name, func(t *testing.T) {
			v := Price(tt.usage, tt.card)
			if v.Resolution != UnresolvedUsage || v.Cost != nil || v.Reason == "" {
				t.Fatalf("got %+v; want unresolved_usage with no cost and a reason", v)
			}
		})
	}
}

func TestPriceUnresolvedPricing(t *testing.T) {
	without := func(cat Category) *RateCard {
		c := testCard()
		delete(c.RatesPerMillion, cat)
		return c
	}
	tests := []struct {
		name  string
		usage TokenUsage
		card  *RateCard
	}{
		{"no card", TokenUsage{Input: 1}, nil},
		{"no input rate", TokenUsage{Input: 1}, without(CategoryInput)},
		{"no output rate", TokenUsage{Output: 1}, without(CategoryOutput)},
		{"no cache read rate", TokenUsage{CacheRead: 1}, without(CategoryCacheRead)},
		{"no cache write rate", TokenUsage{CacheWrite: 1}, without(CategoryCacheWrite)},
		{"no reasoning rate and no fallback", TokenUsage{Reasoning: 1}, without(CategoryReasoning)},
		{"other unit without rate", TokenUsage{Input: 1, Other: map[string]int64{"image_units": 3}}, testCard()},
		{"cost beyond int64", TokenUsage{Input: math.MaxInt64}, func() *RateCard {
			c := testCard()
			c.RatesPerMillion[CategoryInput] = math.MaxInt64
			return c
		}()},
	}
	for _, tt := range tests {
		t.Run(tt.name, func(t *testing.T) {
			v := Price(&tt.usage, tt.card)
			if v.Resolution != UnresolvedPricing || v.Cost != nil || v.Reason == "" {
				t.Fatalf("got %+v; want unresolved_pricing with no cost and a reason", v)
			}
		})
	}
}

func TestPriceInvalidCardIsUnresolved(t *testing.T) {
	tests := []struct {
		name   string
		mutate func(*RateCard)
	}{
		{"empty provider kind", func(c *RateCard) { c.ProviderKind = "" }},
		{"empty model", func(c *RateCard) { c.Model = "" }},
		{"empty source", func(c *RateCard) { c.Source = "" }},
		{"empty version", func(c *RateCard) { c.Version = "" }},
		{"zero effective time", func(c *RateCard) { c.EffectiveFrom = time.Time{} }},
		{"negative rate", func(c *RateCard) { c.RatesPerMillion[CategoryOutput] = -1 }},
		{"unknown category", func(c *RateCard) { c.RatesPerMillion["audio"] = 1 }},
		{"negative other rate", func(c *RateCard) { c.OtherRatesPerMillion["web_search_requests"] = -1 }},
		{"unnamed other rate", func(c *RateCard) { c.OtherRatesPerMillion[""] = 1 }},
		{"reasoning rate and fallback both set", func(c *RateCard) { c.ReasoningAtOutputRate = true }},
		{"fallback without output rate", func(c *RateCard) {
			delete(c.RatesPerMillion, CategoryReasoning)
			delete(c.RatesPerMillion, CategoryOutput)
			c.ReasoningAtOutputRate = true
		}},
	}
	for _, tt := range tests {
		t.Run(tt.name, func(t *testing.T) {
			card := testCard()
			tt.mutate(card)
			if card.Validate() == nil {
				t.Fatal("Validate() = nil, want error")
			}
			v := Price(&TokenUsage{Input: 1}, card)
			if v.Resolution != UnresolvedPricing || v.Cost != nil || v.Source != "" {
				t.Fatalf("got %+v; want unresolved_pricing, no cost, no source", v)
			}
		})
	}
	if err := testCard().Validate(); err != nil {
		t.Fatalf("valid card rejected: %v", err)
	}
}

func TestPriceUnpricedCategoryWithZeroUsageResolves(t *testing.T) {
	card := testCard()
	card.RatesPerMillion = map[Category]int64{CategoryInput: 1_000_000_000}
	card.OtherRatesPerMillion = nil
	usage := &TokenUsage{Input: 2_000_000, Other: map[string]int64{"image_units": 0}}
	if got := mustResolve(t, Price(usage, card)); got != 2_000_000_000 {
		t.Fatalf("cost = %d, want 2_000_000_000", got)
	}
}

func TestPriceOtherUnits(t *testing.T) {
	// 3 searches × 10_000_000_000_000 nano/M ÷ 1_000_000 = 30_000_000 nano = $0.03
	// plus 1_000 input × 3_000_000_000 ÷ 1_000_000 = 3_000_000 nano
	usage := &TokenUsage{Input: 1000, Other: map[string]int64{"web_search_requests": 3}}
	if got := mustResolve(t, Price(usage, testCard())); got != 33_000_000 {
		t.Fatalf("cost = %d, want 33_000_000", got)
	}

	// The reason names the unpriced unit, deterministically.
	usage.Other = map[string]int64{"b_units": 1, "a_units": 1}
	v := Price(usage, testCard())
	if !strings.Contains(v.Reason, `"a_units"`) {
		t.Fatalf("reason = %q, want it to name a_units", v.Reason)
	}
}

func TestPriceReasoningAtOutputRateIsExplicit(t *testing.T) {
	card := testCard()
	delete(card.RatesPerMillion, CategoryReasoning)
	usage := &TokenUsage{Output: 100, Reasoning: 900}

	if v := Price(usage, card); v.Resolution != UnresolvedPricing {
		t.Fatalf("without the flag got %q; reasoning must not silently use the output rate", v.Resolution)
	}
	card.ReasoningAtOutputRate = true
	// (100 + 900) × 15_000_000_000 ÷ 1_000_000 = 15_000_000 nano
	if got := mustResolve(t, Price(usage, card)); got != 15_000_000 {
		t.Fatalf("cost = %d, want 15_000_000", got)
	}
}

func TestPriceLargestExactCost(t *testing.T) {
	// MaxInt64 tokens × 1_000_000 nano/M overflows int64 mid-calculation but the
	// result, MaxInt64 nano, fits: big-int arithmetic must get it exactly.
	card := testCard()
	card.RatesPerMillion[CategoryInput] = 1_000_000
	if got := mustResolve(t, Price(&TokenUsage{Input: math.MaxInt64}, card)); got != math.MaxInt64 {
		t.Fatalf("cost = %d, want MaxInt64", got)
	}
}

func TestSelectRateCardAcrossPriceChange(t *testing.T) {
	jul1 := time.Date(2026, 7, 1, 0, 0, 0, 0, time.UTC)
	card := func(model, version string, from time.Time, inputRate int64) RateCard {
		c := testCard()
		c.Model, c.Version, c.EffectiveFrom = model, version, from
		c.RatesPerMillion = map[Category]int64{CategoryInput: inputRate}
		return *c
	}
	// Deliberately out of order: selection must not depend on slice order.
	cards := []RateCard{
		card("m", "v2", jul1, 2_000_000_000), // $2 / M from Jul 1
		card("m", "v1", jan1, 3_000_000_000), // $3 / M from Jan 1
		card("other", "o1", jan1, 9_000_000_000),
	}

	tests := []struct {
		name    string
		model   string
		at      time.Time
		version string // "" means no card
		cost    int64
	}{
		{"before any card", "m", jan1.Add(-time.Nanosecond), "", 0},
		{"at first effective time", "m", jan1, "v1", 3_000_000_000},
		{"just before change", "m", jul1.Add(-time.Nanosecond), "v1", 3_000_000_000},
		{"at change", "m", jul1, "v2", 2_000_000_000},
		{"long after change", "m", jul1.AddDate(1, 0, 0), "v2", 2_000_000_000},
		{"unknown model", "nope", jul1, "", 0},
	}
	usage := &TokenUsage{Input: 1_000_000}
	for _, tt := range tests {
		t.Run(tt.name, func(t *testing.T) {
			sel := SelectRateCard(cards, "anthropic", tt.model, tt.at)
			v := Price(usage, sel)
			if tt.version == "" {
				if sel != nil || v.Resolution != UnresolvedPricing {
					t.Fatalf("got card %v, resolution %q; want none", sel, v.Resolution)
				}
				return
			}
			if sel == nil || sel.Version != tt.version {
				t.Fatalf("selected %v, want version %s", sel, tt.version)
			}
			if got := mustResolve(t, v); got != tt.cost || v.Version != tt.version {
				t.Fatalf("cost %d version %s, want %d %s", got, v.Version, tt.cost, tt.version)
			}
		})
	}

	if SelectRateCard(cards, "openai", "m", jul1) != nil {
		t.Fatal("provider kind must match")
	}
	sel := SelectRateCard(cards, "anthropic", "m", jul1)
	sel.Version = "mutated"
	if cards[0].Version != "v2" {
		t.Fatal("SelectRateCard must return a copy")
	}

	tied := append(cards, card("m", "v2-dup", jul1, 1))
	if got := SelectRateCard(tied, "anthropic", "m", jul1); got != nil {
		t.Fatalf("tied effective times selected %s; want nil", got.Version)
	}
	// An older tie does not block a newer unique card.
	if got := SelectRateCard(tied, "anthropic", "m", jan1); got == nil || got.Version != "v1" {
		t.Fatalf("selected %v at jan1, want v1", got)
	}
}
