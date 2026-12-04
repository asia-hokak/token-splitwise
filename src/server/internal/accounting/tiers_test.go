package accounting

import (
	"math"
	"strings"
	"testing"
)

// tier prices every category at a distinct whole number of nano-USD per token, times scale.
func tier(maxPrompt, scale int64) PromptTier {
	const perToken = 1_000_000
	return PromptTier{
		MaxPromptTokens: maxPrompt,
		RatesPerMillion: map[Category]int64{
			CategoryInput:      1 * scale * perToken,
			CategoryOutput:     2 * scale * perToken,
			CategoryCacheRead:  3 * scale * perToken,
			CategoryCacheWrite: 4 * scale * perToken,
		},
		OtherRatesPerMillion:  map[string]int64{OtherCacheWrite1h: 5 * scale * perToken, OtherWebSearchRequests: 7 * scale * perToken},
		ReasoningAtOutputRate: true,
	}
}

func tieredCard(bounds ...int64) *RateCard {
	tiers := make([]PromptTier, 0, len(bounds)+1)
	scale := int64(1)
	for _, b := range bounds {
		tiers = append(tiers, tier(b, scale))
		scale *= 10
	}
	tiers = append(tiers, tier(0, scale))
	return &RateCard{
		ProviderKind:   "anthropic",
		Model:          "tiered-model",
		Source:         "https://example.test/pricing",
		Version:        "test-v1",
		EffectiveFrom:  jan1,
		PromptCounting: PromptInputAndCache,
		Tiers:          tiers,
	}
}

func TestPriceTieredValuesTheWholeRequestAtOneTier(t *testing.T) {
	tests := []struct {
		name   string
		bounds []int64
		usage  TokenUsage
		nanos  int64
		tier   string
	}{
		{"well below", []int64{100_000}, TokenUsage{Input: 50_000, Output: 1}, 50_002, "≤100000"},
		{"exactly at the bound", []int64{100_000}, TokenUsage{Input: 100_000, Output: 1}, 100_002, "≤100000"},
		{"one over the bound", []int64{100_000}, TokenUsage{Input: 100_001, Output: 1}, 1_000_030, ">100000"},
		// A vendor's "≥ 200k" high tier is a low tier bounded at 199,999.
		{"below an at-least bound", []int64{199_999}, TokenUsage{Input: 199_999}, 199_999, "≤199999"},
		{"at an at-least bound", []int64{199_999}, TokenUsage{Input: 200_000}, 2_000_000, ">199999"},
		{"middle of three", []int64{10, 20}, TokenUsage{Input: 20, Reasoning: 1}, 20*10 + 20, "≤20"},
		{"top of three", []int64{10, 20}, TokenUsage{Input: 21}, 21 * 100, ">20"},
		// Output, reasoning and web searches are not prompt tokens.
		{"non-prompt usage", []int64{100_000}, TokenUsage{Input: 100_000, Output: 500_000, Reasoning: 500_000,
			Other: map[string]int64{OtherWebSearchRequests: 1_000_000}}, 100_000 + 2_000_000 + 7_000_000, "≤100000"},
	}
	for _, tt := range tests {
		t.Run(tt.name, func(t *testing.T) {
			v := Price(&tt.usage, tieredCard(tt.bounds...))
			if got := mustResolve(t, v); got != tt.nanos || v.Tier != tt.tier {
				t.Fatalf("cost %d at tier %q, want %d at %q", got, v.Tier, tt.nanos, tt.tier)
			}
			if v.Source != "https://example.test/pricing" || v.Version != "test-v1" {
				t.Fatalf("source/version = %q/%q", v.Source, v.Version)
			}
		})
	}
}

// Anthropic: "A request’s prompt length counts all of its input tokens, including cache
// reads and cache writes."
func TestPromptInputAndCacheCountsCacheReadsAndBothCacheWrites(t *testing.T) {
	usage := func(cw1h int64) TokenUsage {
		return TokenUsage{Input: 40_000, CacheRead: 30_000, CacheWrite: 20_000,
			Other: map[string]int64{OtherCacheWrite1h: cw1h}}
	}
	at, over := usage(10_000), usage(10_001)
	if n, ok := PromptTokens(&over, PromptInputAndCache); !ok || n != 100_001 {
		t.Fatalf("PromptTokens = %d, %v; want 100001", n, ok)
	}
	if v := Price(&at, tieredCard(100_000)); mustResolve(t, v) != 40_000+90_000+80_000+50_000 || v.Tier != "≤100000" {
		t.Fatalf("at the bound: %+v", v)
	}
	// Cache hits pay the higher price too once the prompt is over the bound.
	if v := Price(&over, tieredCard(100_000)); mustResolve(t, v) != 400_000+900_000+800_000+500_050 || v.Tier != ">100000" {
		t.Fatalf("over the bound: %+v", v)
	}
}

// OpenAI's input_tokens_details.cache_write_tokens is a breakdown of input_tokens.
func TestPromptInputAndCacheCountsOpenAICacheWrites(t *testing.T) {
	u := TokenUsage{Input: 1, Output: 1_000, Reasoning: 1_000,
		Other: map[string]int64{OtherCacheWrite30m: 10, OtherCacheWrite12h: 100, OtherWebSearchRequests: 1_000}}
	if n, ok := PromptTokens(&u, PromptInputAndCache); !ok || n != 111 {
		t.Fatalf("PromptTokens = %d, %v; want 111", n, ok)
	}
}

func TestPriceTieredUnresolvedWithoutAPromptCount(t *testing.T) {
	if v := Price(nil, tieredCard(100_000)); v.Resolution != UnresolvedUsage || v.Cost != nil || v.Tier != "" {
		t.Fatalf("nil usage: %+v", v)
	}
	overflow := TokenUsage{Input: math.MaxInt64, CacheRead: 1}
	if _, ok := PromptTokens(&overflow, PromptInputAndCache); ok {
		t.Fatal("PromptTokens counted an overflowing prompt")
	}
	if v := Price(&overflow, tieredCard(100_000)); v.Resolution != UnresolvedUsage || v.Cost != nil {
		t.Fatalf("overflowing prompt: %+v", v)
	}
	if _, ok := PromptTokens(&TokenUsage{Input: 1}, "input_only"); ok {
		t.Fatal("PromptTokens counted under an unknown rule")
	}
	unknown := tieredCard(100_000)
	unknown.PromptCounting = "input_only"
	if v := Price(&TokenUsage{Input: 1}, unknown); v.Resolution != UnresolvedPricing || v.Cost != nil {
		t.Fatalf("unknown counting rule: %+v", v)
	}
}

func TestValidateRejectsMalformedTiers(t *testing.T) {
	tests := []struct {
		name   string
		mutate func(c *RateCard)
		want   string
	}{
		{"single tier", func(c *RateCard) { c.Tiers = c.Tiers[2:] }, "at least two tiers"},
		{"bounded last tier", func(c *RateCard) { c.Tiers[2].MaxPromptTokens = 300_000 }, "last tier"},
		{"unbounded first tier", func(c *RateCard) { c.Tiers[0].MaxPromptTokens = 0 }, "increasing"},
		{"negative bound", func(c *RateCard) { c.Tiers[0].MaxPromptTokens = -1 }, "increasing"},
		{"equal bounds", func(c *RateCard) { c.Tiers[1].MaxPromptTokens = 100_000 }, "increasing"},
		{"falling bounds", func(c *RateCard) { c.Tiers[1].MaxPromptTokens = 50_000 }, "increasing"},
		{"no input rate", func(c *RateCard) { delete(c.Tiers[0].RatesPerMillion, CategoryInput) }, "input rate"},
		{"no output rate", func(c *RateCard) {
			for i := range c.Tiers {
				c.Tiers[i].ReasoningAtOutputRate = false
				delete(c.Tiers[i].RatesPerMillion, CategoryOutput)
			}
		}, "output rate"},
		{"categories differ", func(c *RateCard) { delete(c.Tiers[2].RatesPerMillion, CategoryCacheRead) }, "same categories"},
		{"other units differ", func(c *RateCard) { delete(c.Tiers[1].OtherRatesPerMillion, OtherCacheWrite1h) }, "same categories"},
		{"reasoning setting differs", func(c *RateCard) {
			c.Tiers[1].ReasoningAtOutputRate = false
			c.Tiers[1].RatesPerMillion[CategoryReasoning] = 1
		}, "same categories"},
		{"negative tier rate", func(c *RateCard) { c.Tiers[1].RatesPerMillion[CategoryInput] = -1 }, "negative"},
		{"unknown tier category", func(c *RateCard) {
			for i := range c.Tiers {
				c.Tiers[i].RatesPerMillion["image"] = 1
			}
		}, "unknown category"},
		{"flat rates beside tiers", func(c *RateCard) { c.RatesPerMillion = map[Category]int64{CategoryInput: 1} }, "flat rates"},
		{"flat reasoning setting beside tiers", func(c *RateCard) { c.ReasoningAtOutputRate = true }, "flat rates"},
		{"no counting rule", func(c *RateCard) { c.PromptCounting = "" }, "prompt counting"},
		{"unknown counting rule", func(c *RateCard) { c.PromptCounting = "input_only" }, "prompt counting"},
		{"counting rule without tiers", func(c *RateCard) {
			*c = *testCard()
			c.PromptCounting = PromptInputAndCache
		}, "prompt counting"},
	}
	for _, tt := range tests {
		t.Run(tt.name, func(t *testing.T) {
			c := tieredCard(100_000, 200_000)
			if err := c.Validate(); err != nil {
				t.Fatalf("base card invalid: %v", err)
			}
			tt.mutate(c)
			err := c.Validate()
			if err == nil || !strings.Contains(err.Error(), tt.want) {
				t.Fatalf("err = %v, want it to mention %q", err, tt.want)
			}
			if v := Price(&TokenUsage{Input: 1}, c); v.Resolution != UnresolvedPricing {
				t.Fatalf("Price on an invalid card: %+v", v)
			}
		})
	}
}
