package accounting

import (
	"errors"
	"fmt"
	"maps"
	"math/big"
	"slices"
	"time"
)

// TokenUsage is the billable usage of one request. The categories are disjoint:
// Input excludes cache reads and cache writes, and Output excludes Reasoning, so the
// categories sum without double counting. Other holds provider-specific billable units
// (for example "web_search_requests") that none of the five categories covers.
type TokenUsage struct {
	Input      int64
	Output     int64
	CacheRead  int64
	CacheWrite int64
	Reasoning  int64
	Other      map[string]int64
}

// Category names one of the five standard token categories, spelled as in the API.
type Category string

const (
	CategoryInput      Category = "input"
	CategoryOutput     Category = "output"
	CategoryCacheRead  Category = "cache_read"
	CategoryCacheWrite Category = "cache_write"
	CategoryReasoning  Category = "reasoning"
)

// categories is the fixed pricing order; it also fixes which category an
// unresolved_pricing Reason names when several are unpriced.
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

// RateCard is one official price list for one model, effective from a point in time.
// Rates are nano-USD per 1,000,000 tokens (or units). A category absent from
// RatesPerMillion is unpriced, which is different from an explicit 0 (free): usage in
// an unpriced category makes the request unresolved_pricing.
type RateCard struct {
	ProviderKind  string // "anthropic", "openai" or "openai_compatible"
	Model         string // upstream model id, matched exactly
	Source        string // where the rates came from, e.g. the official pricing page URL
	Version       string // effective version of this card
	EffectiveFrom time.Time

	RatesPerMillion      map[Category]int64
	OtherRatesPerMillion map[string]int64 // keyed like TokenUsage.Other

	// ReasoningAtOutputRate bills reasoning tokens at the output rate, for providers
	// that document reasoning as billed output. It must not be combined with an
	// explicit reasoning rate, and it needs an output rate.
	ReasoningAtOutputRate bool
}

// Validate reports whether the card is complete enough to price with. Price treats an
// invalid card as unresolved_pricing; loaders should call Validate to reject bad data.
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

// Resolution says whether a request has a cost. Unresolved requests have no cost and
// are never counted as zero.
type Resolution string

const (
	Resolved          Resolution = "resolved"
	UnresolvedUsage   Resolution = "unresolved_usage"
	UnresolvedPricing Resolution = "unresolved_pricing"
)

// Valuation is the priced result of one request.
type Valuation struct {
	Resolution Resolution
	Cost       *Money // non-nil exactly when Resolution is Resolved; never negative
	Source     string // the applied card's Source; empty if no valid card was given
	Version    string // the applied card's Version; empty if no valid card was given
	Reason     string // why the request is unresolved; empty when resolved
}

var (
	tokensPerMillion = big.NewInt(1_000_000)
	halfMillion      = big.NewInt(500_000)
)

// Price values usage against card.
//
// Missing or malformed usage (nil, a negative count, an unnamed Other unit) is
// unresolved_usage. A nil or invalid card, a non-zero count in a category the card
// does not price, or a cost beyond int64 nano-USD is unresolved_pricing. Categories
// with zero usage need no rate.
//
// Arithmetic is exact: Σ(count × rate per million) is summed in math/big, then divided
// by 1,000,000 once, rounding half up to the nearest nano-USD. Because every term is
// non-negative, half up is also half away from zero. Rounding once per request means
// pricing k parts separately and adding can differ from pricing the whole, by at most
// half a nano-USD per rounding: (k+1)/2 nano-USD.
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

// SelectRateCard returns a copy of the card for providerKind and model with the latest
// EffectiveFrom not after at, so a request is always valued with the rates in force
// when it happened. It returns nil when no card applies, or when two cards for the
// same model share that latest EffectiveFrom, because picking one arbitrarily would
// make historical valuations irreproducible. The copy shares its rate maps with the
// input.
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
