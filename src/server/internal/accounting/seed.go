package accounting

import "time"

// Shared with the proxy adapters that fill TokenUsage.Other.
const (
	// CacheWrite holds 5-minute cache writes only; longer-lived writes are priced differently.
	OtherCacheWrite1h      = "cache_write_1h"
	OtherCacheWrite30m     = "cache_write_30m"
	OtherCacheWrite12h     = "cache_write_12h"
	OtherWebSearchRequests = "web_search_requests"
)

const (
	anthropicPricingURL     = "https://platform.claude.com/docs/en/about-claude/pricing"
	anthropicPricingVersion = "anthropic-api-standard; retrieved 2026-12-04"
)

// Cards take effect when the rates were read: earlier usage stays unresolved_pricing rather
// than valued with rates nobody checked for that period.
var anthropicPricingRetrieved = time.Date(2026, 12, 4, 0, 0, 0, 0, time.UTC)

// AnthropicRateCards returns a fresh copy of the first-party API cards checked against the
// pricing page on 2026-12-04. Standard rates only: US-only inference, fast mode, the Batch
// API and partner clouds price differently and must not use them. Thinking is billed as
// output. Web search is $10 per 1,000 searches, i.e. $10,000 per million.
//
// Claude Haiku 5.5 is tiered: "Claude Haiku 5.5 (for prompts up to 100,000 tokens)" and
// "(for prompts over 100,000 tokens)", so a prompt of exactly 100,000 is in the lower tier.
func AnthropicRateCards() []RateCard {
	type row struct {
		input, cacheWrite5m, cacheWrite1h, cacheRead int64
		output                                       int64
	}
	// The page's "Model pricing" table in cents per million tokens, scaled to nano-USD.
	const cent = nanosPerUSD / 100
	models := []struct {
		model  string
		rows   []row   // one per prompt tier, in the page's order
		bounds []int64 // the inclusive prompt bound of each tier but the last
	}{
		{"claude-fable-5-2", []row{{800 * cent, 1000 * cent, 1600 * cent, 20 * cent, 4000 * cent}}, nil},
		{"claude-opus-5-5", []row{{400 * cent, 500 * cent, 800 * cent, 20 * cent, 2000 * cent}}, nil},
		{"claude-sonnet-5-5", []row{{200 * cent, 250 * cent, 400 * cent, 10 * cent, 1000 * cent}}, nil},
		{"claude-sonnet-4-6", []row{{300 * cent, 375 * cent, 600 * cent, 30 * cent, 1500 * cent}}, nil},
		{"claude-haiku-4-5-20251001", []row{{100 * cent, 125 * cent, 200 * cent, 10 * cent, 500 * cent}}, nil},
		{"claude-haiku-5-5", []row{
			{10 * cent, 12.5 * cent, 20 * cent, 1 * cent, 50 * cent},
			{50 * cent, 62.5 * cent, 100 * cent, 5 * cent, 250 * cent},
		}, []int64{100_000}},
	}
	tier := func(r row) PromptTier {
		return PromptTier{
			RatesPerMillion: map[Category]int64{
				CategoryInput:      r.input,
				CategoryOutput:     r.output,
				CategoryCacheRead:  r.cacheRead,
				CategoryCacheWrite: r.cacheWrite5m,
			},
			OtherRatesPerMillion: map[string]int64{
				OtherCacheWrite1h:      r.cacheWrite1h,
				OtherWebSearchRequests: 10_000 * nanosPerUSD,
			},
			ReasoningAtOutputRate: true,
		}
	}
	cards := make([]RateCard, 0, len(models))
	for _, m := range models {
		c := RateCard{
			ProviderKind:  "anthropic",
			Model:         m.model,
			Source:        anthropicPricingURL,
			Version:       anthropicPricingVersion,
			EffectiveFrom: anthropicPricingRetrieved,
		}
		if len(m.rows) == 1 {
			t := tier(m.rows[0])
			c.RatesPerMillion, c.OtherRatesPerMillion, c.ReasoningAtOutputRate = t.RatesPerMillion, t.OtherRatesPerMillion, t.ReasoningAtOutputRate
		} else {
			c.PromptCounting = PromptInputAndCache
			for i, r := range m.rows {
				t := tier(r)
				if i < len(m.bounds) {
					t.MaxPromptTokens = m.bounds[i]
				}
				c.Tiers = append(c.Tiers, t)
			}
		}
		cards = append(cards, c)
	}
	return cards
}
