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
	// Each call returns independent data.
	cards[0].RatesPerMillion[CategoryInput] = 0
	if AnthropicRateCards()[0].RatesPerMillion[CategoryInput] == 0 {
		t.Fatal("AnthropicRateCards shares state between calls")
	}
}

// The expected costs are the Managed Agents worked example on the pricing page
// (token lines only): 50,000 input + 15,000 output on Claude Opus 5.5 is $0.20 + $0.30,
// and with 40,000 of the input as cache reads it is $0.04 + $0.008 + $0.30.
func TestAnthropicOpus55MatchesPricingPageExample(t *testing.T) {
	at := time.Date(2026, 12, 4, 12, 0, 0, 0, time.UTC)
	card := SelectRateCard(AnthropicRateCards(), "anthropic", "claude-opus-5-5", at)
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
	if SelectRateCard(AnthropicRateCards(), "anthropic", "claude-opus-5-5", before) != nil {
		t.Fatal("rates must not apply before they were verified")
	}
}

// Rates as printed on the pricing page on 2026-12-04, per million tokens:
// base input, 5m cache writes, 1h cache writes, cache hits, output.
func TestAnthropicRateCardsMatchPricingPage(t *testing.T) {
	page := map[string][5]string{
		"claude-fable-5-2":          {"8", "10", "16", "0.20", "40"},
		"claude-opus-5-5":           {"4", "5", "8", "0.20", "20"},
		"claude-sonnet-5-5":         {"2", "2.50", "4", "0.10", "10"},
		"claude-sonnet-4-6":         {"3", "3.75", "6", "0.30", "15"},
		"claude-haiku-4-5-20251001": {"1", "1.25", "2", "0.10", "5"},
	}
	cards := AnthropicRateCards()
	if len(cards) != len(page) {
		t.Fatalf("%d cards, %d page rows", len(cards), len(page))
	}
	for _, c := range cards {
		want, ok := page[c.Model]
		if !ok {
			t.Errorf("card %s has no page row", c.Model)
			continue
		}
		got := [5]int64{
			c.RatesPerMillion[CategoryInput], c.RatesPerMillion[CategoryCacheWrite],
			c.OtherRatesPerMillion[OtherCacheWrite1h], c.RatesPerMillion[CategoryCacheRead],
			c.RatesPerMillion[CategoryOutput],
		}
		for i, dollars := range want {
			m, err := ParseUSD(dollars)
			if err != nil {
				t.Fatal(err)
			}
			if got[i] != m.Nanos() {
				t.Errorf("%s column %d: %s per M, page says %s", c.Model, i, FromNanos(got[i]), dollars)
			}
		}
	}
}
