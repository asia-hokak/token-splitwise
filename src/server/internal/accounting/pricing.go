package accounting

import (
	"errors"
	"fmt"
	"maps"
	"math"
	"math/big"
	"slices"
	"strconv"
	"time"
)

// TokenUsage categories are disjoint so they sum without double counting: Input excludes
// cache reads and writes, and Output excludes Reasoning.
type TokenUsage struct {
	Input      int64
	Output     int64
	CacheRead  int64
	CacheWrite int64
	Reasoning  int64
	Other      map[string]int64
}

// Category values are spelled as in the API.
type Category string

const (
	CategoryInput      Category = "input"
	CategoryOutput     Category = "output"
	CategoryCacheRead  Category = "cache_read"
	CategoryCacheWrite Category = "cache_write"
	CategoryReasoning  Category = "reasoning"
)

// The order also picks which category an unresolved_pricing Reason names.
var categories = []Category{CategoryInput, CategoryOutput, CategoryCacheRead, CategoryCacheWrite, CategoryReasoning}

func (u *TokenUsage) count(c Category) int64 {
	switch c {
	case CategoryInput:
		return u.Input
	case CategoryOutput:
		return u.Output
	case CategoryCacheRead:
		return u.CacheRead
	case CategoryCacheWrite:
		return u.CacheWrite
	default:
		return u.Reasoning
	}
}

func (u *TokenUsage) validate() error {
	for _, c := range categories {
		if u.count(c) < 0 {
			return fmt.Errorf("negative %s count", c)
		}
	}
	for unit, n := range u.Other {
		if unit == "" {
			return errors.New("other unit with empty name")
		}
		if n < 0 {
			return fmt.Errorf("negative %q count", unit)
		}
	}
	return nil
}

// RateCard rates are nano-USD per million tokens (or units). An absent category is unpriced,
// not free: usage in it makes the request unresolved_pricing. Free is an explicit 0.
type RateCard struct {
	ProviderKind  string
	Model         string // matched exactly
	Source        string // e.g. the official pricing page URL
	Version       string
	EffectiveFrom time.Time

	RatesPerMillion      map[Category]int64
	OtherRatesPerMillion map[string]int64 // keyed like TokenUsage.Other

	// Excludes an explicit reasoning rate and requires an output rate.
	ReasoningAtOutputRate bool

	// A tiered card leaves the three rate fields above empty and values each request
	// entirely at the one tier its prompt falls in, counted as PromptCounting says.
	PromptCounting PromptCounting
	Tiers          []PromptTier
}

// PromptTier rates mean what the RateCard fields of the same names mean.
type PromptTier struct {
	MaxPromptTokens       int64 // inclusive; 0 on the last tier, which has no bound
	RatesPerMillion       map[Category]int64
	OtherRatesPerMillion  map[string]int64
	ReasoningAtOutputRate bool
}

// PromptCounting names the vendor rule for which tokens make up a request's prompt.
type PromptCounting string

// The prompt is every input token, cache reads and cache writes of any duration included.
// Anthropic: "A request’s prompt length counts all of its input tokens, including cache
// reads and cache writes." The other vendors that count this way are quoted in seed.go.
const PromptInputAndCache PromptCounting = "input_and_cache"

// PromptTokens is false for an unknown rule or a count beyond int64.
func PromptTokens(u *TokenUsage, rule PromptCounting) (int64, bool) {
	if rule != PromptInputAndCache {
		return 0, false
	}
	var n int64
	for _, c := range []int64{u.Input, u.CacheRead, u.CacheWrite,
		u.Other[OtherCacheWrite1h], u.Other[OtherCacheWrite30m], u.Other[OtherCacheWrite12h]} {
		if c > math.MaxInt64-n {
			return 0, false
		}
		n += c
	}
	return n, true
}

// tierIndex picks the first tier whose bound admits the prompt.
func (c *RateCard) tierIndex(prompt int64) int {
	last := len(c.Tiers) - 1
	for i := range last {
		if prompt <= c.Tiers[i].MaxPromptTokens {
			return i
		}
	}
	return last
}

func (c *RateCard) tier(prompt int64) (*PromptTier, string) {
	i := c.tierIndex(prompt)
	if i < len(c.Tiers)-1 {
		return &c.Tiers[i], "≤" + strconv.FormatInt(c.Tiers[i].MaxPromptTokens, 10)
	}
	return &c.Tiers[i], ">" + strconv.FormatInt(c.Tiers[i-1].MaxPromptTokens, 10)
}

func (c *RateCard) atTier(t *PromptTier) RateCard {
	flat := *c
	flat.PromptCounting, flat.Tiers = "", nil
	flat.RatesPerMillion, flat.OtherRatesPerMillion, flat.ReasoningAtOutputRate = t.RatesPerMillion, t.OtherRatesPerMillion, t.ReasoningAtOutputRate
	return flat
}

// TiersUpTo returns, as flat cards, every tier a prompt of at most maxPrompt tokens could be
// priced at: a flat card is its own only tier, and an invalid card has none.
func (c *RateCard) TiersUpTo(maxPrompt int64) []RateCard {
	if c.Validate() != nil {
		return nil
	}
	if len(c.Tiers) == 0 {
		return []RateCard{*c}
	}
	possible := c.Tiers[:c.tierIndex(maxPrompt)+1]
	flat := make([]RateCard, len(possible))
	for i := range possible {
		flat[i] = c.atTier(&possible[i])
	}
	return flat
}

// Price treats an invalid card as unresolved_pricing; loaders call Validate to reject bad data.
func (c *RateCard) Validate() error {
	switch {
	case c.ProviderKind == "":
		return errors.New("rate card: empty provider kind")
	case c.Model == "":
		return errors.New("rate card: empty model")
	case c.Source == "":
		return errors.New("rate card: empty source")
	case c.Version == "":
		return errors.New("rate card: empty version")
	case c.EffectiveFrom.IsZero():
		return errors.New("rate card: zero effective-from time")
	}
	if len(c.Tiers) == 0 {
		if c.PromptCounting != "" {
			return errors.New("rate card: prompt counting rule without tiers")
		}
		if err := validateRates(c.RatesPerMillion, c.OtherRatesPerMillion, c.ReasoningAtOutputRate); err != nil {
			return fmt.Errorf("rate card: %w", err)
		}
		return nil
	}
	switch {
	case len(c.RatesPerMillion) > 0 || len(c.OtherRatesPerMillion) > 0 || c.ReasoningAtOutputRate:
		return errors.New("rate card: flat rates set together with tiers")
	case c.PromptCounting != PromptInputAndCache:
		return fmt.Errorf("rate card: unknown prompt counting rule %q", c.PromptCounting)
	case len(c.Tiers) < 2:
		return errors.New("rate card: a tiered card needs at least two tiers")
	}
	first := &c.Tiers[0]
	for i := range c.Tiers {
		t := &c.Tiers[i]
		last := i == len(c.Tiers)-1
		switch {
		case last && t.MaxPromptTokens != 0:
			return errors.New("rate card: the last tier must have no prompt bound")
		case !last && (t.MaxPromptTokens <= 0 || i > 0 && t.MaxPromptTokens <= c.Tiers[i-1].MaxPromptTokens):
			return errors.New("rate card: tier prompt bounds must be positive and strictly increasing")
		}
		if err := validateRates(t.RatesPerMillion, t.OtherRatesPerMillion, t.ReasoningAtOutputRate); err != nil {
			return fmt.Errorf("rate card: tier %d: %w", i+1, err)
		}
		if _, ok := t.RatesPerMillion[CategoryInput]; !ok {
			return fmt.Errorf("rate card: tier %d has no input rate", i+1)
		}
		if _, ok := t.RatesPerMillion[CategoryOutput]; !ok {
			return fmt.Errorf("rate card: tier %d has no output rate", i+1)
		}
		if !sameKeys(t.RatesPerMillion, first.RatesPerMillion) || !sameKeys(t.OtherRatesPerMillion, first.OtherRatesPerMillion) ||
			t.ReasoningAtOutputRate != first.ReasoningAtOutputRate {
			return fmt.Errorf("rate card: tier %d does not price the same categories as tier 1", i+1)
		}
	}
	return nil
}

func validateRates(rates map[Category]int64, other map[string]int64, reasoningAtOutputRate bool) error {
	for cat, rate := range rates {
		if !slices.Contains(categories, cat) {
			return fmt.Errorf("unknown category %q", cat)
		}
		if rate < 0 {
			return fmt.Errorf("negative %s rate", cat)
		}
	}
	for unit, rate := range other {
		if unit == "" {
			return errors.New("other unit with empty name")
		}
		if rate < 0 {
			return fmt.Errorf("negative %q rate", unit)
		}
	}
	if reasoningAtOutputRate {
		if _, ok := rates[CategoryReasoning]; ok {
			return errors.New("reasoning rate set together with ReasoningAtOutputRate")
		}
		if _, ok := rates[CategoryOutput]; !ok {
			return errors.New("ReasoningAtOutputRate without an output rate")
		}
	}
	return nil
}

func sameKeys[K comparable, V any](a, b map[K]V) bool {
	if len(a) != len(b) {
		return false
	}
	for k := range a {
		if _, ok := b[k]; !ok {
			return false
		}
	}
	return true
}

func (c *RateCard) rate(cat Category) (int64, bool) {
	if cat == CategoryReasoning && c.ReasoningAtOutputRate {
		cat = CategoryOutput
	}
	r, ok := c.RatesPerMillion[cat]
	return r, ok
}

// An unresolved request has no cost and is never counted as zero.
type Resolution string

const (
	Resolved          Resolution = "resolved"
	UnresolvedUsage   Resolution = "unresolved_usage"
	UnresolvedPricing Resolution = "unresolved_pricing"
)

type Valuation struct {
	Resolution Resolution
	Cost       *Money // non-nil exactly when Resolution is Resolved; never negative
	Source     string // empty if no valid card was given
	Version    string // empty if no valid card was given
	Tier       string // the prompt tier priced at, e.g. "≤100000" or ">100000"; empty for a flat card
	Reason     string
}

var (
	tokensPerMillion = big.NewInt(1_000_000)
	halfMillion      = big.NewInt(500_000)
)

// Zero-usage categories need no rate; anything unpriceable is unresolved, never zero.
//
// Σ(count × rate) is exact in math/big, divided by 1,000,000 once and rounded half up, which
// is half away from zero because no term is negative. Rounding once per request means pricing
// k parts separately can differ from pricing the whole by at most (k+1)/2 nano-USD.
func Price(usage *TokenUsage, card *RateCard) Valuation {
	if usage == nil {
		return Valuation{Resolution: UnresolvedUsage, Reason: "no usage reported"}
	}
	if err := usage.validate(); err != nil {
		return Valuation{Resolution: UnresolvedUsage, Reason: err.Error()}
	}
	if card == nil {
		return Valuation{Resolution: UnresolvedPricing, Reason: "no rate card"}
	}
	if err := card.Validate(); err != nil {
		return Valuation{Resolution: UnresolvedPricing, Reason: err.Error()}
	}

	v := Valuation{Source: card.Source, Version: card.Version}
	rates := card
	if len(card.Tiers) > 0 {
		prompt, ok := PromptTokens(usage, card.PromptCounting)
		if !ok {
			return Valuation{Resolution: UnresolvedUsage, Reason: "prompt token count exceeds int64"}
		}
		var t *PromptTier
		t, v.Tier = card.tier(prompt)
		flat := card.atTier(t)
		rates = &flat
	}
	unpriced := func(what string) Valuation {
		v.Resolution = UnresolvedPricing
		v.Reason = "rate card has no " + what + " rate"
		return v
	}

	sum := new(big.Int)
	term := new(big.Int)
	add := func(count, rate int64) {
		term.SetInt64(count)
		sum.Add(sum, term.Mul(term, big.NewInt(rate)))
	}
	for _, cat := range categories {
		n := usage.count(cat)
		if n == 0 {
			continue
		}
		rate, ok := rates.rate(cat)
		if !ok {
			return unpriced(string(cat))
		}
		add(n, rate)
	}
	for _, unit := range slices.Sorted(maps.Keys(usage.Other)) {
		n := usage.Other[unit]
		if n == 0 {
			continue
		}
		rate, ok := rates.OtherRatesPerMillion[unit]
		if !ok {
			return unpriced(fmt.Sprintf("%q", unit))
		}
		add(n, rate)
	}

	sum.Add(sum, halfMillion)
	sum.Quo(sum, tokensPerMillion) // sum >= 0, so truncation is floor
	if !sum.IsInt64() {
		v.Resolution = UnresolvedPricing
		v.Reason = "cost exceeds the int64 nano-USD range"
		return v
	}
	cost := FromNanos(sum.Int64())
	v.Resolution = Resolved
	v.Cost = &cost
	return v
}
