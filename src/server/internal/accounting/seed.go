package accounting

import (
	"fmt"
	"maps"
	"slices"
	"strings"
	"time"
)

// Shared with the proxy adapters that fill TokenUsage.Other.
const (
	// CacheWrite holds 5-minute cache writes only; longer-lived writes are priced differently.
	OtherCacheWrite1h      = "cache_write_1h"
	OtherCacheWrite30m     = "cache_write_30m"
	OtherCacheWrite12h     = "cache_write_12h"
	OtherWebSearchRequests = "web_search_requests"
)

// Cards take effect when the rates were read: earlier usage stays unresolved_pricing rather
// than valued with rates nobody checked for that period.
var pricesRetrieved = time.Date(2026, 12, 4, 0, 0, 0, 0, time.UTC)

// A family is one price page, read at its standard rates only: batch, flex, priority, fast,
// regional and promotional rates differ and must not use these cards. Each row gives the
// page's figures in USD per million tokens, in columns order; "-" is a figure the page leaves
// blank, so that category stays unpriced.
//
// Reasoning is priced as output on every card: the proxy derives reasoning tokens from the
// completion or output token count of every wire API it speaks, which the vendor bills at its
// output rate.
type family struct {
	source, version string
	columns         []string         // a Category or a TokenUsage.Other key per figure
	other           map[string]int64 // nano-USD per million, on every card of the family
	counting        PromptCounting   // how a tiered row counts the prompt
	models          []makerModel
}

type makerModel struct {
	id    string
	tiers []string  // one row per prompt tier, in the page's order
	bound int64     // the first tier's inclusive prompt bound; 0 for a flat price
	from  time.Time // zero for the retrieval date
}

var families = []family{
	{
		// The "Model pricing" table. Thinking is billed as output. Web search is $10 per 1,000
		// searches, i.e. $10,000 per million. Claude Haiku 5.5 is tiered: "(for prompts up to
		// 100,000 tokens)" and "(for prompts over 100,000 tokens)".
		source:   "https://platform.claude.com/docs/en/about-claude/pricing",
		version:  "anthropic-api-standard; retrieved 2026-12-04",
		columns:  []string{"input", "cache_write", OtherCacheWrite1h, "cache_read", "output"},
		other:    map[string]int64{OtherWebSearchRequests: 10_000 * nanosPerUSD},
		counting: PromptInputAndCache,
		models: []makerModel{
			{id: "claude-fable-5-2", tiers: []string{"8 10 16 0.20 40"}},
			{id: "claude-fable-5-1", tiers: []string{"10 12.50 20 0.25 50"}},
			{id: "claude-fable-5", tiers: []string{"10 12.50 20 1 50"}},
			{id: "claude-opus-5-5", tiers: []string{"4 5 8 0.20 20"}},
			{id: "claude-opus-4-8", tiers: []string{"5 6.25 10 0.50 25"}},
			{id: "claude-sonnet-5-5", tiers: []string{"2 2.50 4 0.10 10"}},
			{id: "claude-sonnet-5", tiers: []string{"2 2.50 4 0.20 10"}},
			{id: "claude-sonnet-4-6", tiers: []string{"3 3.75 6 0.30 15"}},
			{id: "claude-haiku-5-5", tiers: []string{"0.10 0.125 0.20 0.01 0.50", "0.50 0.625 1 0.05 2.50"}, bound: 100_000},
			{id: "claude-haiku-4-5-20251001", tiers: []string{"1 1.25 2 0.10 5"}},
		},
	},
	{
		// Standard, one row per context tier. Reasoning tokens "are billed as output tokens"
		// (https://developers.openai.com/api/docs/guides/reasoning).
		//
		// The page defines "Short context: ≤272K input tokens. Long context: >272K input
		// tokens." The gpt-5.5 table label reads "<272K", as does gpt-5.4's, which disagrees at
		// exactly 272,000; the definition is followed. The gpt-5.5 model page prices ">272K
		// input tokens ... at 2x input and 1.5x output for the full session"
		// (https://developers.openai.com/api/docs/models/gpt-5.5); a request carries its whole
		// conversation, so that is per request. Input tokens are usage.input_tokens, of which
		// input_tokens_details.cached_tokens ("retrieved from the cache") and cache_write_tokens
		// ("written to the cache") are a breakdown
		// (https://developers.openai.com/api/reference/resources/responses).
		//
		// gpt-5.6-cyber's long-context row is blank and its model page caps input at 272,000
		// tokens, so it is flat.
		source:   "https://developers.openai.com/api/docs/pricing",
		version:  "openai-api-standard; retrieved 2026-12-04",
		columns:  []string{"input", "output", "cache_read", OtherCacheWrite30m, OtherCacheWrite12h},
		counting: PromptInputAndCache,
		models: []makerModel{
			{id: "chat-latest", tiers: []string{"5.00 30.00 0.50 - -"}},
			{id: "gpt-4.1", tiers: []string{"2.00 8.00 0.50 - -"}},
			{id: "gpt-4.1-mini", tiers: []string{"0.40 1.60 0.10 - -"}},
			{id: "gpt-4o", tiers: []string{"2.50 10.00 1.25 - -"}},
			{id: "gpt-4o-mini", tiers: []string{"0.15 0.60 0.075 - -"}},
			{id: "gpt-5", tiers: []string{"1.25 10.00 0.125 - -"}},
			{id: "gpt-5-mini", tiers: []string{"0.25 2.00 0.025 - -"}},
			{id: "gpt-5-nano", tiers: []string{"0.05 0.40 0.005 - -"}},
			{id: "gpt-5-pro", tiers: []string{"15.00 120.00 - - -"}},
			{id: "gpt-5-search-api", tiers: []string{"1.25 10.00 0.125 - -"}},
			{id: "gpt-5.1", tiers: []string{"1.25 10.00 0.125 - -"}},
			{id: "gpt-5.2", tiers: []string{"1.75 14.00 0.175 - -"}},
			{id: "gpt-5.2-pro", tiers: []string{"21.00 168.00 - - -"}},
			{id: "gpt-5.3-codex", tiers: []string{"1.75 14.00 0.175 - -"}},
			{id: "gpt-5.4", tiers: []string{"2.50 15.00 0.25 - -", "5.00 22.50 0.50 - -"}, bound: 272_000},
			{id: "gpt-5.4-mini", tiers: []string{"0.75 4.50 0.075 - -"}},
			{id: "gpt-5.4-nano", tiers: []string{"0.20 1.25 0.02 - -"}},
			{id: "gpt-5.4-pro", tiers: []string{"30.00 180.00 - - -", "60.00 270.00 - - -"}, bound: 272_000},
			{id: "gpt-5.5", tiers: []string{"5.00 30.00 0.50 - -", "10.00 45.00 1.00 - -"}, bound: 272_000},
			{id: "gpt-5.5-pro", tiers: []string{"30.00 180.00 - - -", "60.00 270.00 - - -"}, bound: 272_000},
			{id: "gpt-5.6-cyber", tiers: []string{"12.50 75.00 1.25 15.625 31.25"}},
			{id: "gpt-5.6-luna", tiers: []string{"0.20 1.20 0.02 0.25 0.50", "0.40 1.80 0.04 0.50 1.00"}, bound: 272_000},
			{id: "gpt-5.6-sol", tiers: []string{"5.00 30.00 0.50 6.25 12.50", "10.00 45.00 1.00 12.50 25.00"}, bound: 272_000},
			{id: "gpt-5.6-terra", tiers: []string{"2.00 12.00 0.20 2.50 5.00", "4.00 18.00 0.40 5.00 10.00"}, bound: 272_000},
			{id: "gpt-6-astra", tiers: []string{"10.00 50.00 1.00 12.50 25.00", "20.00 75.00 2.00 25.00 50.00"}, bound: 272_000},
			{id: "gpt-6-cyber", tiers: []string{"20.00 100.00 2.00 25.00 50.00", "40.00 150.00 4.00 50.00 100.00"}, bound: 272_000},
			{id: "gpt-6-luna", tiers: []string{"0.10 0.50 0.01 0.125 0.25", "0.20 0.75 0.02 0.25 0.50"}, bound: 272_000},
			{id: "gpt-6-sol", tiers: []string{"2.00 10.00 0.20 2.50 5.00", "4.00 15.00 0.40 5.00 10.00"}, bound: 272_000},
			{id: "gpt-6.1-sol", tiers: []string{"2.00 10.00 0.10 2.50 5.00", "4.00 15.00 0.20 5.00 10.00"}, bound: 272_000},
			{id: "gpt-6.1-terra", tiers: []string{"1.00 5.00 0.05 1.25 2.50", "2.00 7.50 0.10 2.50 5.00"}, bound: 272_000},
			{id: "gpt-6.2-astra", tiers: []string{"8.00 40.00 0.40 10.00 20.00", "16.00 60.00 0.80 20.00 40.00"}, bound: 272_000},
			{id: "gpt-6.2-sol", tiers: []string{"2.00 10.00 0.10 2.50 5.00", "4.00 15.00 0.20 5.00 10.00"}, bound: 272_000},
			{id: "o3", tiers: []string{"2.00 8.00 0.50 - -"}},
			{id: "o3-pro", tiers: []string{"20.00 80.00 - - -"}},
		},
	},
	{
		// Standard, Paid Tier: Input price | Output price (including thinking tokens) | Context
		// caching price. Caching storage is billed per hour, and no write price is published.
		// Gemini 3.8 Flash: "$0.75 through December 31, 2026. $1.50 starting January 1, 2027."
		source:  "https://aistudio.google.com/docs/pricing",
		version: "google-api-standard; retrieved 2026-12-04",
		columns: []string{"input", "output", "cache_read"},
		models: []makerModel{
			{id: "gemini-3.8-flash", tiers: []string{"0.75 3.75 0.075"}},
			{id: "gemini-3.8-flash", tiers: []string{"1.50 7.50 0.15"}, from: time.Date(2027, 1, 1, 0, 0, 0, 0, time.UTC)},
			{id: "gemini-4-argon", tiers: []string{"4.00 20.00 0.20"}},
			{id: "gemini-4-carbon", tiers: []string{"4.00 20.00 0.20"}},
			{id: "gemini-4-hydrogen", tiers: []string{"1.50 7.50 0.075"}},
			{id: "gemini-4-neon", tiers: []string{"3.00 15.00 0.15"}},
		},
	},
	{
		// "Models listed with two rows use long context pricing: requests whose prompt reaches
		// the listed token threshold are billed at the higher rate for all tokens in the
		// request"; the rows read "< 200k prompt tokens" and "≥ 200k prompt tokens". Cached
		// tokens count and reasoning is billed as output: "Long context pricing applies when
		// total prompt tokens (including cached tokens) exceed the model's long context
		// threshold"; "Reasoning tokens | Full completion token price"
		// (https://docs.grok.com/developers/advanced-api-usage/prompt-caching/usage-and-pricing).
		// That "exceed" disagrees with "reaches" at exactly 200,000; the price table is followed.
		source:   "https://docs.grok.com/docs/models",
		version:  "xai-api-standard; retrieved 2026-12-04",
		columns:  []string{"input", "cache_read", "output"},
		counting: PromptInputAndCache,
		models: []makerModel{
			{id: "grok-4.5", tiers: []string{"2.00 0.30 6.00", "4.00 0.60 12.00"}, bound: 199_999},
			{id: "grok-4.6", tiers: []string{"2.00 0.50 6.00", "4.00 1.00 12.00"}, bound: 199_999},
			{id: "grok-4.7", tiers: []string{"2.00 0.50 6.00", "4.00 1.00 12.00"}, bound: 199_999},
		},
	},
	{
		// K3: Input | Output | Cached Input | 5m writes | 1h writes; the K2 table has no write
		// columns. A 5-minute write is the default TTL.
		source:  "https://platform.kimi.ai/docs/pricing/chat",
		version: "moonshot-api-standard; retrieved 2026-12-04",
		columns: []string{"input", "output", "cache_read", "cache_write", OtherCacheWrite1h},
		models: []makerModel{
			{id: "kimi-k3", tiers: []string{"3.00 15.00 0.30 3.00 6.00"}},
			{id: "kimi-k3.1-pro", tiers: []string{"2.00 10.00 0.20 2.00 4.00"}},
			{id: "kimi-k2.7-code", tiers: []string{"0.95 4.00 0.19 - -"}},
		},
	},
	{
		// Singapore (International) Original prices: Input | Output, the same in thinking and
		// non-thinking modes. The third figure is explicit cache creation, "billed at 125% of
		// the standard input token price" for qwen3.8-max
		// (https://www.alibabacloud.com/help/en/model-studio/context-cache); the other cache
		// prices of these models are only in the Model Studio console.
		source:  "https://www.alibabacloud.com/help/en/model-studio/model-pricing",
		version: "alibaba-api-standard; retrieved 2026-12-04",
		columns: []string{"input", "output", "cache_write"},
		models: []makerModel{
			{id: "qwen3.8-flash", tiers: []string{"0.15 0.47 -"}},
			{id: "qwen3.8-max", tiers: []string{"2 6 2.50"}},
			{id: "qwen4-max", tiers: []string{"1.5 4.5 -"}},
		},
	},
	{
		// Model pricing (USD / million tokens): Input | Output | Cache. List prices: Hy4's
		// limited-time 50% discount is not used.
		source:  "https://www.tencentcloud.com/document/product/1300/78937",
		version: "tencent-api-standard; retrieved 2026-12-04",
		columns: []string{"input", "output", "cache_read"},
		models: []makerModel{
			{id: "hy3", tiers: []string{"0.132 0.528 0.033"}},
			{id: "hy4", tiers: []string{"0.834 2.501 0.042"}},
			{id: "hy4-preview", tiers: []string{"0.834 2.501 0.042"}},
		},
	},
	{
		// Input | Cached Input | Output. "Cached Input Storage" is storage, not a write price.
		source:  "https://docs.z.ai/guides/overview/pricing",
		version: "zhipu-api-standard; retrieved 2026-12-04",
		columns: []string{"input", "cache_read", "output"},
		models: []makerModel{
			{id: "GLM-5.2", tiers: []string{"1.4 0.26 4.4"}},
			{id: "GLM-5.3", tiers: []string{"1.4 0.26 4.4"}},
			{id: "GLM-5.3-Flash", tiers: []string{"0.15 0.03 0.50"}},
		},
	},
	{
		// Overseas real-time, dollar / M tokens: Input cache hit | Input cache miss | Output.
		source:  "https://mimo.mi.com/docs/en-US/price/pay-as-you-go",
		version: "xiaomi-api-standard; retrieved 2026-12-04",
		columns: []string{"cache_read", "input", "output"},
		models: []makerModel{
			{id: "mimo-v2.6-pro", tiers: []string{"0.0036 0.435 0.87"}},
			{id: "mimo-v2.6-flash", tiers: []string{"0.0028 0.14 0.28"}},
		},
	},
	{
		// Standard: Input | Output | Prompt caching Read.
		source:  "https://platform.minimax.io/docs/pricing/overview",
		version: "minimax-api-standard; retrieved 2026-12-04",
		columns: []string{"input", "output", "cache_read"},
		models: []makerModel{
			{id: "MiniMax-M3.1-Flash", tiers: []string{"0.15 0.60 0.015"}},
		},
	},
	{
		// Input (cache miss) | Input (cache hit) | Output.
		source:  "https://platform.stepfun.ai/docs/en/pricing/details",
		version: "stepfun-api-standard; retrieved 2026-12-04",
		columns: []string{"input", "cache_read", "output"},
		models: []makerModel{
			{id: "step-5-preview", tiers: []string{"1.00 0.10 2.70"}},
		},
	},
	{
		// Muse Spark, Contributor mode, the mode of the -contributor ids: Input | Cached input |
		// Output.
		source:  "https://dev.meta.ai/docs/pricing-rate-limits",
		version: "meta-api-standard; retrieved 2026-12-04",
		columns: []string{"input", "cache_read", "output"},
		models: []makerModel{
			{id: "muse-spark-1.2-contributor", tiers: []string{"0.10 0.002 0.20"}},
			{id: "muse-spark-1.3-contributor", tiers: []string{"0.10 0.002 0.20"}},
		},
	},
	{
		// The retail prices behind
		// https://azure.microsoft.com/en-us/pricing/details/ai-foundry-models/microsoft/,
		// which renders them client-side. Global meters: Input | Cached Input | Output.
		source:  "https://prices.azure.com/api/retail/prices?$filter=productName%20eq%20%27MAI%20Models%27",
		version: "microsoft-api-standard; retrieved 2026-12-04",
		columns: []string{"input", "cache_read", "output"},
		models: []makerModel{
			{id: "MAI Code Flash 1.1", tiers: []string{"0.2 0.02 1.2"}},
		},
	},
	{
		// "Beam Contributor: Free"; beam-free is its OpenCode Go id.
		source:  "https://opencode.ai/docs/go/",
		version: "opencode-free; retrieved 2026-12-04",
		columns: []string{"input", "cache_read", "output"},
		models:  []makerModel{{id: "beam-free", tiers: []string{"0 0 0"}}},
	},
	{
		// revisit: free only for a limited time ("Hy4 flash Free is free on OpenCode for a limited
		// time.", https://opencode.ai/docs/console/models/).
		source:  "https://opencode.ai/docs/console/models/",
		version: "opencode-free; retrieved 2026-12-04",
		columns: []string{"input", "cache_read", "output"},
		models:  []makerModel{{id: "hy4-flash-free", tiers: []string{"0 0 0"}}},
	},
}

type alias struct{ model, maker string }

func same(ids ...string) []alias {
	out := make([]alias, len(ids))
	for i, id := range ids {
		out[i] = alias{id, id}
	}
	return out
}

// providerModels maps the model ids each provider kind sends upstream to the maker model whose
// list price they take; the subscription kinds have no per-token price of their own. Ids not
// listed stay unpriced.
var providerModels = map[string][]alias{
	"anthropic": same("claude-fable-5-2", "claude-opus-5-5", "claude-sonnet-5-5", "claude-sonnet-4-6",
		"claude-haiku-4-5-20251001", "claude-haiku-5-5"),
	"openai": append(same("chat-latest", "gpt-4.1", "gpt-4.1-mini", "gpt-4o", "gpt-4o-mini", "gpt-5",
		"gpt-5-mini", "gpt-5-nano", "gpt-5-pro", "gpt-5-search-api", "gpt-5.1", "gpt-5.2", "gpt-5.2-pro",
		"gpt-5.3-codex", "gpt-5.4", "gpt-5.4-mini", "gpt-5.4-nano", "gpt-5.4-pro", "gpt-5.5", "gpt-5.5-pro",
		"gpt-5.6-cyber", "gpt-5.6-luna", "gpt-5.6-sol", "gpt-5.6-terra", "gpt-6-astra", "gpt-6-cyber",
		"gpt-6-luna", "gpt-6-sol", "gpt-6.1-sol", "gpt-6.1-terra", "gpt-6.2-astra", "gpt-6.2-sol", "o3",
		"o3-pro"),
		// Snapshots on the gpt-4o model page, and "The `gpt-5.6` alias routes requests to GPT-5.6 Sol."
		alias{"gpt-4o-2024-08-06", "gpt-4o"}, alias{"gpt-4o-2024-11-20", "gpt-4o"}, alias{"gpt-5.6", "gpt-5.6-sol"}),
	"chatgpt_codex": same("gpt-5.6-luna", "gpt-5.6-sol", "gpt-5.6-terra", "gpt-6-astra", "gpt-6-luna",
		"gpt-6-sol", "gpt-6.1-sol", "gpt-6.1-terra", "gpt-6.2-astra", "gpt-6.2-sol"),
	"github_copilot": append(same("gpt-5.3-codex", "gpt-5.4-nano", "gpt-5.6-luna", "gpt-5.6-sol",
		"gpt-6-astra", "gpt-6-luna", "gpt-6-sol", "gpt-6.1-sol", "gpt-6.1-terra", "gpt-6.2-astra",
		"gpt-6.2-sol", "claude-fable-5", "claude-sonnet-5", "gemini-3.8-flash", "gemini-4-argon",
		"gemini-4-carbon", "gemini-4-hydrogen", "gemini-4-neon", "kimi-k3", "grok-4.5", "grok-4.6",
		"grok-4.7"),
		alias{"claude-fable-5.1", "claude-fable-5-1"},
		alias{"claude-fable-5.2", "claude-fable-5-2"},
		alias{"claude-opus-4.8", "claude-opus-4-8"},
		alias{"claude-opus-5.5", "claude-opus-5-5"},
		alias{"claude-sonnet-4.6", "claude-sonnet-4-6"},
		alias{"claude-sonnet-5.5", "claude-sonnet-5-5"},
		alias{"claude-haiku-5.5", "claude-haiku-5-5"},
		// The snapshot Anthropic's claude-haiku-4-5 alias resolves to.
		alias{"claude-haiku-4.5", "claude-haiku-4-5-20251001"},
		alias{"mai-code-1.1-flash", "MAI Code Flash 1.1"}),
	"opencode_go": append(same("gpt-5.6-luna", "gpt-6-luna", "claude-haiku-5-5", "gemini-4-argon",
		"grok-4.7", "kimi-k3", "kimi-k3.1-pro", "kimi-k2.7-code", "qwen3.8-flash", "qwen3.8-max",
		"qwen4-max", "hy3", "hy4", "hy4-preview", "mimo-v2.6-pro", "mimo-v2.6-flash", "step-5-preview",
		"muse-spark-1.2-contributor", "muse-spark-1.3-contributor", "beam-free", "hy4-flash-free"),
		alias{"glm-5.2", "GLM-5.2"},
		alias{"glm-5.3", "GLM-5.3"},
		alias{"glm-5.3-flash", "GLM-5.3-Flash"},
		alias{"minimax-m3.1-flash", "MiniMax-M3.1-Flash"}),
}

// SeedRateCards returns a fresh copy of every seeded card, ordered by provider kind.
func SeedRateCards() []RateCard {
	type price struct {
		f *family
		m *makerModel
	}
	prices := map[string][]price{}
	for i := range families {
		f := &families[i]
		for j := range f.models {
			m := &f.models[j]
			prices[m.id] = append(prices[m.id], price{f, m})
		}
	}
	var cards []RateCard
	for _, kind := range slices.Sorted(maps.Keys(providerModels)) {
		for _, a := range providerModels[kind] {
			for _, p := range prices[a.maker] {
				cards = append(cards, p.f.card(kind, a.model, p.m))
			}
		}
	}
	return cards
}

func (f *family) card(kind, model string, m *makerModel) RateCard {
	c := RateCard{ProviderKind: kind, Model: model, Source: f.source, Version: f.version, EffectiveFrom: pricesRetrieved}
	if !m.from.IsZero() {
		c.Version += "; effective " + m.from.Format(time.DateOnly)
		c.EffectiveFrom = m.from
	}
	if len(m.tiers) == 1 {
		t := f.tier(m.tiers[0])
		c.RatesPerMillion, c.OtherRatesPerMillion, c.ReasoningAtOutputRate = t.RatesPerMillion, t.OtherRatesPerMillion, t.ReasoningAtOutputRate
		return c
	}
	c.PromptCounting = f.counting
	for i, row := range m.tiers {
		t := f.tier(row)
		if i == 0 {
			t.MaxPromptTokens = m.bound
		}
		c.Tiers = append(c.Tiers, t)
	}
	return c
}

// tier panics on a malformed row: the rows are constants, and the tests build every card.
func (f *family) tier(row string) PromptTier {
	figures := strings.Fields(row)
	if len(figures) != len(f.columns) {
		panic(fmt.Sprintf("accounting: price row %q has %d figures for %d columns", row, len(figures), len(f.columns)))
	}
	t := PromptTier{RatesPerMillion: map[Category]int64{}, OtherRatesPerMillion: maps.Clone(f.other), ReasoningAtOutputRate: true}
	for i, figure := range figures {
		if figure == "-" {
			continue
		}
		usd, err := ParseUSD(figure)
		if err != nil {
			panic(fmt.Sprintf("accounting: price row %q: %v", row, err))
		}
		if col := f.columns[i]; slices.Contains(categories, Category(col)) {
			t.RatesPerMillion[Category(col)] = usd.Nanos()
		} else {
			if t.OtherRatesPerMillion == nil {
				t.OtherRatesPerMillion = map[string]int64{}
			}
			t.OtherRatesPerMillion[col] = usd.Nanos()
		}
	}
	return t
}
