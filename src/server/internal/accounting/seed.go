package accounting

import "time"

// Shared with the proxy adapters that fill TokenUsage.Other.
const (
	// CacheWrite holds 5-minute cache writes only; 1-hour writes are priced differently.
	OtherCacheWrite1h      = "cache_write_1h"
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
// API and partner clouds price differently and must not use them. Prompt-length-tiered
// models (Claude Haiku 5.5) are left out; one flat card cannot express them. Thinking is
// billed as output. Web search is $10 per 1,000 searches, i.e. $10,000 per million.
func AnthropicRateCards() []RateCard {
	type row struct {
		model                                        string
		input, cacheWrite5m, cacheWrite1h, cacheRead int64
		output                                       int64
	}
	// The page's "Model pricing" table in cents per million tokens, scaled to nano-USD.
	const cent = NanosPerUSD / 100
	rows := []row{
		{"claude-fable-5-2", 800 * cent, 1000 * cent, 1600 * cent, 20 * cent, 4000 * cent},
		{"claude-opus-5-5", 400 * cent, 500 * cent, 800 * cent, 20 * cent, 2000 * cent},
		{"claude-sonnet-5-5", 200 * cent, 250 * cent, 400 * cent, 10 * cent, 1000 * cent},
		{"claude-sonnet-4-6", 300 * cent, 375 * cent, 600 * cent, 30 * cent, 1500 * cent},
		{"claude-haiku-4-5-20251001", 100 * cent, 125 * cent, 200 * cent, 10 * cent, 500 * cent},
	}
	cards := make([]RateCard, 0, len(rows))
	for _, r := range rows {
		cards = append(cards, RateCard{
			ProviderKind:  "anthropic",
			Model:         r.model,
			Source:        anthropicPricingURL,
			Version:       anthropicPricingVersion,
			EffectiveFrom: anthropicPricingRetrieved,
			RatesPerMillion: map[Category]int64{
				CategoryInput:      r.input,
				CategoryOutput:     r.output,
				CategoryCacheRead:  r.cacheRead,
				CategoryCacheWrite: r.cacheWrite5m,
			},
			OtherRatesPerMillion: map[string]int64{
				OtherCacheWrite1h:      r.cacheWrite1h,
				OtherWebSearchRequests: 10_000 * NanosPerUSD,
			},
			ReasoningAtOutputRate: true,
		})
	}
	return cards
}
