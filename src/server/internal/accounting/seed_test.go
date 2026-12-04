package accounting

import (
	"testing"
	"time"
)

func TestAnthropicRateCardsAreValidAndUnique(t *testing.T) {
	cards := AnthropicRateCards()
	if len(cards) == 0 {
		t.Fatal("no cards")
	}
	seen := map[string]bool{}
	for _, c := range cards {
		if err := c.Validate(); err != nil {
			t.Errorf("%s: %v", c.Model, err)
		}
		if seen[c.Model] {
			t.Errorf("duplicate card for %s", c.Model)
		}
		seen[c.Model] = true
	}
	cards[0].RatesPerMillion[CategoryInput] = 0
	if AnthropicRateCards()[0].RatesPerMillion[CategoryInput] == 0 {
		t.Fatal("AnthropicRateCards shares state between calls")
	}
}

// The expected costs are the Managed Agents worked example on the pricing page
// (token lines only): 50,000 input + 15,000 output on Claude Opus 5.5 is $0.20 + $0.30,
// and with 40,000 of the input as cache reads it is $0.04 + $0.008 + $0.30.
func TestAnthropicOpus55MatchesPricingPageExample(t *testing.T) {
	var card *RateCard
	for _, c := range AnthropicRateCards() {
		if c.Model == "claude-opus-5-5" {
			card = &c
		}
	}
	if card == nil {
		t.Fatal("no card for claude-opus-5-5")
	}
	tests := []struct {
		usage TokenUsage
		want  string
	}{
		{TokenUsage{Input: 50_000, Output: 15_000}, "0.5"},
		{TokenUsage{Input: 10_000, CacheRead: 40_000, Output: 15_000}, "0.348"},
		// Thinking is billed output: 10,000 reasoning tokens at $20 / M = $0.20.
		{TokenUsage{Reasoning: 10_000}, "0.2"},
		// 1h cache writes at $8 / M and 2 web searches at $10 / 1,000.
		{TokenUsage{Other: map[string]int64{OtherCacheWrite1h: 1_000_000, OtherWebSearchRequests: 2}}, "8.02"},
	}
	for _, tt := range tests {
		v := Price(&tt.usage, card)
		if got := mustResolve(t, v); v.Cost.String() != tt.want {
			t.Errorf("usage %+v: cost %s (%d nanos), want %s", tt.usage, v.Cost, got, tt.want)
		}
	}
}

func TestAnthropicRateCardsNotBeforeRetrieval(t *testing.T) {
	before := time.Date(2026, 12, 3, 23, 59, 59, 0, time.UTC)
	for _, c := range AnthropicRateCards() {
		if !c.EffectiveFrom.After(before) {
			t.Fatalf("%s: rates must not apply before they were verified", c.Model)
		}
	}
}

// Rates as printed on the pricing page on 2026-12-04, per million tokens:
// base input, 5m cache writes, 1h cache writes, cache hits, output. A tiered model has one
// row per tier, in tier order.
func TestAnthropicRateCardsMatchPricingPage(t *testing.T) {
	page := map[string][][5]string{
		"claude-fable-5-2":          {{"8", "10", "16", "0.20", "40"}},
		"claude-opus-5-5":           {{"4", "5", "8", "0.20", "20"}},
		"claude-sonnet-5-5":         {{"2", "2.50", "4", "0.10", "10"}},
		"claude-sonnet-4-6":         {{"3", "3.75", "6", "0.30", "15"}},
		"claude-haiku-4-5-20251001": {{"1", "1.25", "2", "0.10", "5"}},
		"claude-haiku-5-5":          {{"0.10", "0.125", "0.20", "0.01", "0.50"}, {"0.50", "0.625", "1", "0.05", "2.50"}},
	}
	cards := AnthropicRateCards()
	if len(cards) != len(page) {
		t.Fatalf("%d cards, %d page models", len(cards), len(page))
	}
	for _, c := range cards {
		want, ok := page[c.Model]
		if !ok {
			t.Errorf("card %s has no page row", c.Model)
			continue
		}
		type rates struct {
			flat  map[Category]int64
			other map[string]int64
		}
		got := []rates{{c.RatesPerMillion, c.OtherRatesPerMillion}}
		if len(c.Tiers) > 0 {
			got = got[:0]
			for _, tier := range c.Tiers {
				got = append(got, rates{tier.RatesPerMillion, tier.OtherRatesPerMillion})
			}
		}
		if len(got) != len(want) {
			t.Errorf("%s: %d tiers, page has %d rows", c.Model, len(got), len(want))
			continue
		}
		for row, r := range got {
			cols := [5]int64{
				r.flat[CategoryInput], r.flat[CategoryCacheWrite], r.other[OtherCacheWrite1h],
				r.flat[CategoryCacheRead], r.flat[CategoryOutput],
			}
			for i, dollars := range want[row] {
				m, err := ParseUSD(dollars)
				if err != nil {
					t.Fatal(err)
				}
				if cols[i] != m.Nanos() {
					t.Errorf("%s row %d column %d: %s per M, page says %s", c.Model, row, i, FromNanos(cols[i]), dollars)
				}
			}
		}
	}
}

// The page: "Claude Haiku 5.5 (for prompts up to 100,000 tokens)" and "(for prompts over
// 100,000 tokens)"; "A request’s prompt length counts all of its input tokens, including
// cache reads and cache writes."
func TestAnthropicHaiku55PromptTiers(t *testing.T) {
	var card *RateCard
	for _, c := range AnthropicRateCards() {
		if c.Model == "claude-haiku-5-5" {
			card = &c
		}
	}
	if card == nil {
		t.Fatal("no card for claude-haiku-5-5")
	}
	tests := []struct {
		usage TokenUsage
		want  string
		tier  string
	}{
		// 100,000 × $0.10 / M + 1,000 × $0.50 / M
		{TokenUsage{Input: 100_000, Output: 1_000}, "0.0105", "≤100000"},
		// 100,001 × $0.50 / M + 1,000 × $2.50 / M
		{TokenUsage{Input: 100_001, Output: 1_000}, "0.0525005", ">100000"},
		// 1 input + 90,000 cache hits + 9,999 5m writes + 1 1h write is 100,001 prompt tokens:
		// $0.0000005 + $0.0045 + $0.006249375 + $0.000001, plus 1,000 thinking tokens billed as
		// output at $2.50 / M ($0.0025) and one web search ($0.01).
		{TokenUsage{Input: 1, CacheRead: 90_000, CacheWrite: 9_999, Reasoning: 1_000,
			Other: map[string]int64{OtherCacheWrite1h: 1, OtherWebSearchRequests: 1}}, "0.023250875", ">100000"},
	}
	for _, tt := range tests {
		v := Price(&tt.usage, card)
		if got := mustResolve(t, v); v.Cost.String() != tt.want || v.Tier != tt.tier {
			t.Errorf("usage %+v: cost %s (%d nanos) at %q, want %s at %q", tt.usage, v.Cost, got, v.Tier, tt.want, tt.tier)
		}
	}
}
