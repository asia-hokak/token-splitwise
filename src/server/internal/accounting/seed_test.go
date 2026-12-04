package accounting

import (
	"maps"
	"net/url"
	"slices"
	"strings"
	"testing"
	"time"
)

// seedCard is the card in force at `at`, as the ledger's lookup picks it.
func seedCard(t *testing.T, kind, model string, at time.Time) *RateCard {
	t.Helper()
	var card *RateCard
	for _, c := range SeedRateCards() {
		if c.ProviderKind == kind && c.Model == model && !c.EffectiveFrom.After(at) &&
			(card == nil || c.EffectiveFrom.After(card.EffectiveFrom)) {
			card = &c
		}
	}
	if card == nil {
		t.Fatalf("no %s card for %s at %s", kind, model, at)
	}
	return card
}

var afterRetrieval = time.Date(2026, 12, 5, 0, 0, 0, 0, time.UTC)

// rates flattens each tier's categories and other units into one map, a flat card being one tier.
func rates(c *RateCard) []map[string]int64 {
	tiers := c.Tiers
	if len(tiers) == 0 {
		tiers = []PromptTier{{RatesPerMillion: c.RatesPerMillion, OtherRatesPerMillion: c.OtherRatesPerMillion}}
	}
	out := make([]map[string]int64, len(tiers))
	for i, tier := range tiers {
		out[i] = maps.Clone(tier.OtherRatesPerMillion)
		if out[i] == nil {
			out[i] = map[string]int64{}
		}
		for cat, r := range tier.RatesPerMillion {
			out[i][string(cat)] = r
		}
	}
	return out
}

func TestSeedRateCardsAreValidAndUnique(t *testing.T) {
	cards := SeedRateCards()
	if len(cards) == 0 {
		t.Fatal("no cards")
	}
	seen := map[string]bool{}
	for _, c := range cards {
		if err := c.Validate(); err != nil {
			t.Errorf("%s %s: %v", c.ProviderKind, c.Model, err)
		}
		for _, k := range []string{c.Version, c.EffectiveFrom.String()} {
			if key := c.ProviderKind + " " + c.Model + " " + k; seen[key] {
				t.Errorf("duplicate card %s", key)
			} else {
				seen[key] = true
			}
		}
	}
	cards[0].RatesPerMillion[CategoryInput] = 0
	if SeedRateCards()[0].RatesPerMillion[CategoryInput] == 0 {
		t.Fatal("SeedRateCards shares state between calls")
	}
}

func TestSeedRateCardsCiteTheirMaker(t *testing.T) {
	makers := map[string]string{
		"platform.claude.com":   "anthropic",
		"developers.openai.com": "openai",
		"aistudio.google.com":   "google",
		"docs.grok.com":         "xai",
		"platform.kimi.ai":      "moonshot",
		"www.alibabacloud.com":  "alibaba",
		"www.tencentcloud.com":  "tencent",
		"docs.z.ai":             "zhipu",
		"mimo.mi.com":           "xiaomi",
		"platform.minimax.io":   "minimax",
		"platform.stepfun.ai":   "stepfun",
		"dev.meta.ai":           "meta",
		"prices.azure.com":      "microsoft",
		"opencode.ai":           "opencode",
	}
	for _, c := range SeedRateCards() {
		u, err := url.Parse(c.Source)
		maker, ok := makers[u.Host]
		switch {
		case err != nil || u.Scheme != "https" || !ok:
			t.Errorf("%s %s: source %q is not an https page of a known maker", c.ProviderKind, c.Model, c.Source)
		case !strings.HasPrefix(c.Version, maker+"-") || !strings.Contains(c.Version, "; retrieved 2026-12-04"):
			t.Errorf("%s %s: version %q does not name %s and the retrieval date", c.ProviderKind, c.Model, c.Version, maker)
		}
	}
}

func TestSeedRateCardsNotBeforeRetrieval(t *testing.T) {
	before := time.Date(2026, 12, 3, 23, 59, 59, 0, time.UTC)
	for _, c := range SeedRateCards() {
		if !c.EffectiveFrom.After(before) {
			t.Fatalf("%s %s: rates must not apply before they were verified", c.ProviderKind, c.Model)
		}
	}
}

func TestFamilyColumnsAreCategoriesOrKnownUnits(t *testing.T) {
	units := []string{OtherCacheWrite1h, OtherCacheWrite30m, OtherCacheWrite12h}
	for _, f := range families {
		for _, col := range f.columns {
			if !slices.Contains(categories, Category(col)) && !slices.Contains(units, col) {
				t.Errorf("%s: unknown column %q", f.source, col)
			}
		}
	}
}

// Only OpenCode documents these as free; any other 0 would be an unpublished price read as free.
func TestSeedRateCardsAreZeroOnlyWhereDocumentedFree(t *testing.T) {
	free := map[string]bool{"beam-free": true, "hy4-flash-free": true}
	for _, c := range SeedRateCards() {
		isFree := c.ProviderKind == "opencode_go" && free[c.Model]
		for _, tier := range rates(&c) {
			for unit, r := range tier {
				if (r == 0) != isFree {
					t.Errorf("%s %s: %s rate %d", c.ProviderKind, c.Model, unit, r)
				}
			}
		}
	}
}

func TestProviderModelsTakeAMakerPrice(t *testing.T) {
	priced := map[string]bool{}
	for _, f := range families {
		for _, m := range f.models {
			priced[m.id] = true
		}
	}
	for kind, aliases := range providerModels {
		seen := map[string]bool{}
		for _, a := range aliases {
			if !priced[a.maker] {
				t.Errorf("%s %s: no maker price for %q", kind, a.model, a.maker)
			}
			if seen[a.model] {
				t.Errorf("%s %s: mapped twice", kind, a.model)
			}
			seen[a.model] = true
		}
	}
}

// The chat models each provider lists in OpenCode v2.4.4's models.dev snapshot.
var providerLists = map[string]string{
	"github_copilot": `gpt-5.3-codex gpt-5.4-nano gpt-5.6-luna gpt-5.6-sol gpt-6-astra gpt-6-luna gpt-6-sol
		gpt-6.1-sol gpt-6.1-terra gpt-6.2-astra gpt-6.2-sol claude-fable-5 claude-fable-5.1 claude-fable-5.2
		claude-haiku-4.5 claude-haiku-5.5 claude-opus-4.8 claude-opus-5.5 claude-sonnet-4.6 claude-sonnet-5
		claude-sonnet-5.5 gemini-3.8-flash gemini-4-argon gemini-4-carbon gemini-4-hydrogen gemini-4-neon
		kimi-k3 grok-4.5 grok-4.6 grok-4.7 mai-code-1.1-flash mai-code-2 mai-code-2-flash`,
	"chatgpt_codex": `gpt-5.6-luna gpt-5.6-sol gpt-5.6-terra gpt-6-astra gpt-6-luna gpt-6-sol gpt-6.1-sol
		gpt-6.1-terra gpt-6.2-astra gpt-6.2-sol`,
	"opencode_go": `gpt-5.6-luna gpt-6-luna claude-haiku-5-5 gemini-4-argon gemini-4-argon-contributor
		cat-jam-free crouton-alpha-free hungerg-free iceman-contributor-free space-bunny qwen3.7-plus
		qwen3.8-flash qwen3.8-max qwen4-max longcat-2.0 longcat-2.5 longcat-2.5-free longcat-2.5-preview-free
		minimax-m2.7 minimax-m3 minimax-m3.1-flash minimax-m3.1-flash-free kimi-k2.7-code kimi-k3
		kimi-k3.1-pro hy3 hy4 hy4-flash-free hy4-preview mimo-v2.5 mimo-v2.5-pro mimo-v2.6-flash
		mimo-v2.6-pro grok-4.7 glm-5.2 glm-5.3 glm-5.3-flash deepseek-v4-pro deepseek-v4.1-flash
		muse-spark-1.2-contributor muse-spark-1.3-contributor step-5-preview step-5-preview-free beam-free`,
	"openai": `chat-latest gpt-4.1 gpt-4.1-mini gpt-4o gpt-4o-2024-08-06 gpt-4o-2024-11-20 gpt-4o-mini gpt-5
		gpt-5-mini gpt-5-nano gpt-5-pro gpt-5-search-api gpt-5.1 gpt-5.2 gpt-5.2-pro gpt-5.3-codex gpt-5.4
		gpt-5.4-mini gpt-5.4-nano gpt-5.4-pro gpt-5.5 gpt-5.5-pro gpt-5.6 gpt-5.6-cyber gpt-5.6-luna
		gpt-5.6-sol gpt-5.6-terra gpt-6-astra gpt-6-astra-healthcare gpt-6-cyber gpt-6-luna gpt-6-sol
		gpt-6.1-sol gpt-6.1-sol-healthcare gpt-6.1-terra gpt-6.2-astra gpt-6.2-astra-healthcare gpt-6.2-sol
		gpt-6.2-sol-healthcare gpt-audio gpt-audio-1.5 gpt-audio-mini gpt-daybreak-blue-latest
		gpt-daybreak-red-latest o3 o3-pro`,
}

func TestProviderModelsAreOnTheProviderList(t *testing.T) {
	for kind, aliases := range providerModels {
		if kind == "anthropic" {
			continue // first-party ids, checked against the pricing page below
		}
		list, ok := providerLists[kind]
		if !ok {
			t.Errorf("%s: no provider list", kind)
			continue
		}
		listed := strings.Fields(list)
		for _, a := range aliases {
			if !slices.Contains(listed, a.model) {
				t.Errorf("%s: %s is not on the provider's list", kind, a.model)
			}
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
	n := 0
	for _, c := range SeedRateCards() {
		if c.ProviderKind != "anthropic" {
			continue
		}
		n++
		want, ok := page[c.Model]
		if !ok {
			t.Errorf("card %s has no page row", c.Model)
			continue
		}
		got := rates(&c)
		if len(got) != len(want) {
			t.Errorf("%s: %d tiers, page has %d rows", c.Model, len(got), len(want))
			continue
		}
		for row, r := range got {
			cols := [5]int64{r["input"], r["cache_write"], r[OtherCacheWrite1h], r["cache_read"], r["output"]}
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
	if n != len(page) {
		t.Fatalf("%d anthropic cards, %d page models", n, len(page))
	}
}

// One card per maker checked against the page it cites, as read on 2026-12-04. Each want is
// the card's full rate set per tier, so an extra or a missing category fails too.
func TestSeedRatesMatchTheirPages(t *testing.T) {
	tests := []struct {
		kind, model, quote string
		want               []map[string]string
	}{
		{"github_copilot", "claude-opus-5.5",
			`"Claude Opus 5.5 | $4 / MTok | $5 / MTok | $8 / MTok | $0.20 / MTok | $20 / MTok"; web search "$10 USD per 1,000 searches"`,
			[]map[string]string{{"input": "4", "cache_write": "5", OtherCacheWrite1h: "8", "cache_read": "0.20", "output": "20",
				OtherWebSearchRequests: "10000"}}},
		{"chatgpt_codex", "gpt-6.2-sol",
			`"| gpt-6.2-sol | $2.00 | $10.00 | $0.10 | $2.50 | $5.00 | $4.00 | $15.00 | $0.20 | $5.00 | $10.00 |"`,
			[]map[string]string{
				{"input": "2", "output": "10", "cache_read": "0.10", OtherCacheWrite30m: "2.50", OtherCacheWrite12h: "5"},
				{"input": "4", "output": "15", "cache_read": "0.20", OtherCacheWrite30m: "5", OtherCacheWrite12h: "10"}}},
		{"github_copilot", "gemini-4-carbon",
			`Input price "$4.00"; Output price (including thinking tokens) "$20.00"; Context caching price "$0.20"`,
			[]map[string]string{{"input": "4", "output": "20", "cache_read": "0.20"}}},
		{"opencode_go", "kimi-k3",
			"`kimi-k3`, `$3.00 / MTok`, `$15.00 / MTok`, `$0.30 / MTok`, `$3.00 / MTok`, `$6.00 / MTok`",
			[]map[string]string{{"input": "3", "output": "15", "cache_read": "0.30", "cache_write": "3", OtherCacheWrite1h: "6"}}},
		{"opencode_go", "qwen3.8-max",
			`"qwen3.8-max ... 0<Token≤1M | $2 | $6"; "Cache creation is billed at 125% of the standard input token price"`,
			[]map[string]string{{"input": "2", "output": "6", "cache_write": "2.50"}}},
	}
	for _, tt := range tests {
		t.Run(tt.kind+"/"+tt.model, func(t *testing.T) {
			got := rates(seedCard(t, tt.kind, tt.model, afterRetrieval))
			if len(got) != len(tt.want) {
				t.Fatalf("%d tiers, want %d (%s)", len(got), len(tt.want), tt.quote)
			}
			for i, want := range tt.want {
				nanos := map[string]int64{}
				for unit, dollars := range want {
					m, err := ParseUSD(dollars)
					if err != nil {
						t.Fatal(err)
					}
					nanos[unit] = m.Nanos()
				}
				if !maps.Equal(got[i], nanos) {
					t.Errorf("tier %d = %v, want %v (%s)", i, got[i], nanos, tt.quote)
				}
			}
		})
	}
}

// "$0.75 through December 31, 2026. $1.50 starting January 1, 2027."
func TestGemini38FlashDoublesOn20270101(t *testing.T) {
	for _, tt := range []struct {
		at    time.Time
		input string
	}{
		{afterRetrieval, "0.75"},
		{time.Date(2026, 12, 31, 23, 59, 59, 999_999_000, time.UTC), "0.75"},
		{time.Date(2027, 1, 1, 0, 0, 0, 0, time.UTC), "1.5"},
	} {
		c := seedCard(t, "github_copilot", "gemini-3.8-flash", tt.at)
		if got := FromNanos(c.RatesPerMillion[CategoryInput]).String(); got != tt.input {
			t.Errorf("at %s: input %s per M (%s), want %s", tt.at, got, c.Version, tt.input)
		}
	}
}

// The expected costs are the Managed Agents worked example on the pricing page
// (token lines only): 50,000 input + 15,000 output on Claude Opus 5.5 is $0.20 + $0.30,
// and with 40,000 of the input as cache reads it is $0.04 + $0.008 + $0.30.
func TestAnthropicOpus55MatchesPricingPageExample(t *testing.T) {
	card := seedCard(t, "anthropic", "claude-opus-5-5", afterRetrieval)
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

type tierCase struct {
	usage TokenUsage
	want  string
	tier  string
}

func checkTiers(t *testing.T, card *RateCard, tests []tierCase) {
	t.Helper()
	for _, tt := range tests {
		v := Price(&tt.usage, card)
		if got := mustResolve(t, v); v.Cost.String() != tt.want || v.Tier != tt.tier {
			t.Errorf("%s: usage %+v: cost %s (%d nanos) at %q, want %s at %q", card.Model, tt.usage, v.Cost, got, v.Tier, tt.want, tt.tier)
		}
	}
}

// The page: "Claude Haiku 5.5 (for prompts up to 100,000 tokens)" and "(for prompts over
// 100,000 tokens)"; "A request’s prompt length counts all of its input tokens, including
// cache reads and cache writes."
func TestAnthropicHaiku55PromptTiers(t *testing.T) {
	checkTiers(t, seedCard(t, "anthropic", "claude-haiku-5-5", afterRetrieval), []tierCase{
		// 100,000 × $0.10 / M + 1,000 × $0.50 / M
		{TokenUsage{Input: 100_000, Output: 1_000}, "0.0105", "≤100000"},
		// 100,001 × $0.50 / M + 1,000 × $2.50 / M
		{TokenUsage{Input: 100_001, Output: 1_000}, "0.0525005", ">100000"},
		// 1 input + 90,000 cache hits + 9,999 5m writes + 1 1h write is 100,001 prompt tokens:
		// $0.0000005 + $0.0045 + $0.006249375 + $0.000001, plus 1,000 thinking tokens billed as
		// output at $2.50 / M ($0.0025) and one web search ($0.01).
		{TokenUsage{Input: 1, CacheRead: 90_000, CacheWrite: 9_999, Reasoning: 1_000,
			Other: map[string]int64{OtherCacheWrite1h: 1, OtherWebSearchRequests: 1}}, "0.023250875", ">100000"},
	})
}

// "Short context: ≤272K input tokens. Long context: >272K input tokens."; gpt-5.5 is $5 / $30
// / $0.50 cached short and $10 / $45 / $1.00 long. Cached tokens are part of the input.
func TestOpenAIContextTiers(t *testing.T) {
	checkTiers(t, seedCard(t, "openai", "gpt-5.5", afterRetrieval), []tierCase{
		// 200,000 × $5 + 72,000 × $0.50 + 1,000 × $30, per M
		{TokenUsage{Input: 200_000, CacheRead: 72_000, Output: 1_000}, "1.066", "≤272000"},
		// 200,001 × $10 + 72,000 × $1 + (1,000 output + 1,000 reasoning) × $45, per M
		{TokenUsage{Input: 200_001, CacheRead: 72_000, Output: 1_000, Reasoning: 1_000}, "2.16201", ">272000"},
	})
	// gpt-6-luna's 30m writes ($0.125 short, $0.25 long) count toward the prompt.
	checkTiers(t, seedCard(t, "chatgpt_codex", "gpt-6-luna", afterRetrieval), []tierCase{
		{TokenUsage{Input: 72_000, Other: map[string]int64{OtherCacheWrite30m: 200_000}}, "0.0322", "≤272000"},
		{TokenUsage{Input: 72_001, Other: map[string]int64{OtherCacheWrite30m: 200_000}}, "0.0644002", ">272000"},
	})
}

// "grok-4.7 (< 200k prompt tokens) | 500k | $2.00 | $0.50 | $6.00" and "(≥ 200k prompt tokens)
// | 500k | $4.00 | $1.00 | $12.00"; cached tokens count toward the prompt.
func TestXAIContextTiers(t *testing.T) {
	checkTiers(t, seedCard(t, "opencode_go", "grok-4.7", afterRetrieval), []tierCase{
		// 100,000 × $2 + 99,999 × $0.50 + 1,000 × $6, per M
		{TokenUsage{Input: 100_000, CacheRead: 99_999, Output: 1_000}, "0.2559995", "≤199999"},
		// 100,000 × $4 + 100,000 × $1 + 1,000 × $12, per M
		{TokenUsage{Input: 100_000, CacheRead: 100_000, Output: 1_000}, "0.512", ">199999"},
	})
}
