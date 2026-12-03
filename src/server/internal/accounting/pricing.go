package accounting

import (
	"errors"
	"fmt"
	"maps"
	"math/big"
	"slices"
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
	for cat, rate := range c.RatesPerMillion {
		if !slices.Contains(categories, cat) {
			return fmt.Errorf("rate card: unknown category %q", cat)
		}
		if rate < 0 {
			return fmt.Errorf("rate card: negative %s rate", cat)
		}
	}
	for unit, rate := range c.OtherRatesPerMillion {
		if unit == "" {
			return errors.New("rate card: other unit with empty name")
		}
		if rate < 0 {
			return fmt.Errorf("rate card: negative %q rate", unit)
		}
	}
	if c.ReasoningAtOutputRate {
		if _, ok := c.RatesPerMillion[CategoryReasoning]; ok {
			return errors.New("rate card: reasoning rate set together with ReasoningAtOutputRate")
		}
		if _, ok := c.RatesPerMillion[CategoryOutput]; !ok {
			return errors.New("rate card: ReasoningAtOutputRate without an output rate")
		}
	}
	return nil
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
	Reason     string
}

var (
	tokensPerMillion = big.NewInt(1_000_000)
	halfMillion      = big.NewInt(500_000)
)

// Price returns unresolved_usage for missing or malformed usage, and unresolved_pricing for a
// nil or invalid card, a non-zero count the card does not price, or a cost beyond int64
// nano-USD. Zero-usage categories need no rate.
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
		rate, ok := card.rate(cat)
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
		rate, ok := card.OtherRatesPerMillion[unit]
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

// SelectRateCard returns a copy of the card in force at at (latest EffectiveFrom not after
// it), sharing its rate maps. It returns nil when none applies or when two cards tie for
// it: picking one arbitrarily would make historical valuations irreproducible.
func SelectRateCard(cards []RateCard, providerKind, model string, at time.Time) *RateCard {
	var best *RateCard
	tied := false
	for i := range cards {
		c := &cards[i]
		if c.ProviderKind != providerKind || c.Model != model || c.EffectiveFrom.After(at) {
			continue
		}
		switch {
		case best == nil || c.EffectiveFrom.After(best.EffectiveFrom):
			best, tied = c, false
		case c.EffectiveFrom.Equal(best.EffectiveFrom):
			tied = true
		}
	}
	if best == nil || tied {
		return nil
	}
	selected := *best
	return &selected
}
