package ledger

import (
	"context"
	"errors"
	"fmt"
	"maps"
	"reflect"
	"strconv"
	"time"

	"github.com/jackc/pgx/v5"
	"github.com/jackc/pgx/v5/pgxpool"

	"github.com/asia-hokak/token-splitwise/server/internal/accounting"
	"github.com/asia-hokak/token-splitwise/server/internal/storage"
)

// LoadRateCards stores new cards and fails, storing nothing, on an invalid or duplicate
// card or on a stored version whose rates differ: published versions are immutable.
func LoadRateCards(ctx context.Context, pool *pgxpool.Pool, cards []accounting.RateCard) error {
	byVersion := make(map[string]bool, len(cards))
	byEffective := make(map[string]bool, len(cards))
	for _, c := range cards {
		if err := checkLoadable(&c); err != nil {
			return fmt.Errorf("ledger: %s: %w", cardName(&c), err)
		}
		vk := c.ProviderKind + "\x00" + c.Model + "\x00" + c.Version
		ek := c.ProviderKind + "\x00" + c.Model + "\x00" + strconv.FormatInt(c.EffectiveFrom.UnixMicro(), 10)
		switch {
		case byVersion[vk]:
			return fmt.Errorf("ledger: %s: duplicate provider kind, model and version", cardName(&c))
		case byEffective[ek]:
			return fmt.Errorf("ledger: %s: another card for this model takes effect at the same time", cardName(&c))
		}
		byVersion[vk], byEffective[ek] = true, true
	}
	return storage.WithTx(ctx, pool, func(tx pgx.Tx) error {
		for i := range cards {
			if err := storeRateCard(ctx, tx, &cards[i]); err != nil {
				return fmt.Errorf("ledger: %s: %w", cardName(&cards[i]), err)
			}
		}
		return nil
	})
}

// LookupRateCard reads the card in force at `at` from the database, so cards added after
// startup are used. It never falls back across provider kinds or model aliases.
func LookupRateCard(ctx context.Context, q storage.Querier, kind, model string, at time.Time) (card *accounting.RateCard, id string, err error) {
	var version string
	var row cardRow
	// UNIQUE (provider_kind, model, effective_from) rules out a tie for the latest card.
	err = q.QueryRow(ctx, `SELECT id, version, source, effective_from, input_nano_per_mtok,
			output_nano_per_mtok, cache_read_nano_per_mtok, cache_write_nano_per_mtok,
			reasoning_nano_per_mtok, other_nano_per_mtok, prompt_tiers
		FROM rate_cards
		WHERE provider_kind = $1 AND model = $2 AND effective_from <= $3
		ORDER BY effective_from DESC
		LIMIT 1`, kind, model, at).Scan(&id, &version, &row.source, &row.effectiveFrom, &row.input,
		&row.output, &row.cacheRead, &row.cacheWrite, &row.reasn, &row.other, &row.tiers)
	if errors.Is(err, pgx.ErrNoRows) {
		return nil, "", nil
	}
	if err != nil {
		return nil, "", fmt.Errorf("ledger: look up rate card: %w", err)
	}
	c := row.card(kind, model, version)
	return &c, id, nil
}

func checkLoadable(c *accounting.RateCard) error {
	if err := c.Validate(); err != nil {
		return err
	}
	if len(c.Tiers) == 0 { // Validate requires both in every tier
		if _, ok := c.RatesPerMillion[accounting.CategoryInput]; !ok {
			return errors.New("input rate is required")
		}
		if _, ok := c.RatesPerMillion[accounting.CategoryOutput]; !ok {
			return errors.New("output rate is required")
		}
	}
	// timestamptz keeps microseconds; finer times would not match the stored card on reload.
	if c.EffectiveFrom.Truncate(time.Microsecond) != c.EffectiveFrom {
		return errors.New("effective-from time has sub-microsecond precision")
	}
	return nil
}

// cardRow is the rate_cards form of a card; a nil rate is an unpriced category. A tiered
// card has nil flat rates, empty other and non-nil tiers.
type cardRow struct {
	source                                      string
	effectiveFrom                               time.Time
	input, output, cacheRead, cacheWrite, reasn *int64
	other                                       map[string]int64
	tiers                                       *tiersDoc
}

// tiersDoc is the prompt_tiers column; see migration 0012 for its shape.
type tiersDoc struct {
	PromptCounting accounting.PromptCounting `json:"prompt_counting"`
	Tiers          []tierDoc                 `json:"tiers"`
}

type tierDoc struct {
	MaxPromptTokens *int64                        `json:"max_prompt_tokens"` // null on the last tier
	Rates           map[accounting.Category]int64 `json:"nano_per_mtok"`
	Other           map[string]int64              `json:"other_nano_per_mtok"`
}

// storedRates stores the rate reasoning is billed at, so the row alone reproduces the price.
func storedRates(rates map[accounting.Category]int64, other map[string]int64, reasoningAtOutputRate bool) (map[accounting.Category]int64, map[string]int64) {
	rates = maps.Clone(rates)
	if reasoningAtOutputRate {
		rates[accounting.CategoryReasoning] = rates[accounting.CategoryOutput]
	}
	if other = maps.Clone(other); other == nil {
		other = map[string]int64{}
	}
	return rates, other
}

func rowOf(c *accounting.RateCard) cardRow {
	row := cardRow{source: c.Source, effectiveFrom: c.EffectiveFrom, other: map[string]int64{}}
	if len(c.Tiers) > 0 {
		row.tiers = &tiersDoc{PromptCounting: c.PromptCounting}
		for _, t := range c.Tiers {
			d := tierDoc{}
			d.Rates, d.Other = storedRates(t.RatesPerMillion, t.OtherRatesPerMillion, t.ReasoningAtOutputRate)
			if t.MaxPromptTokens != 0 {
				d.MaxPromptTokens = &t.MaxPromptTokens
			}
			row.tiers.Tiers = append(row.tiers.Tiers, d)
		}
		return row
	}
	var rates map[accounting.Category]int64
	rates, row.other = storedRates(c.RatesPerMillion, c.OtherRatesPerMillion, c.ReasoningAtOutputRate)
	rate := func(cat accounting.Category) *int64 {
		if r, ok := rates[cat]; ok {
			return &r
		}
		return nil
	}
	row.input, row.output = rate(accounting.CategoryInput), rate(accounting.CategoryOutput)
	row.cacheRead, row.cacheWrite = rate(accounting.CategoryCacheRead), rate(accounting.CategoryCacheWrite)
	row.reasn = rate(accounting.CategoryReasoning)
	return row
}

func (r cardRow) card(kind, model, version string) accounting.RateCard {
	c := accounting.RateCard{
		ProviderKind:  kind,
		Model:         model,
		Source:        r.source,
		Version:       version,
		EffectiveFrom: r.effectiveFrom,
	}
	if r.tiers != nil {
		c.PromptCounting = r.tiers.PromptCounting
		for _, d := range r.tiers.Tiers {
			t := accounting.PromptTier{RatesPerMillion: d.Rates, OtherRatesPerMillion: d.Other}
			if d.MaxPromptTokens != nil {
				t.MaxPromptTokens = *d.MaxPromptTokens
			}
			c.Tiers = append(c.Tiers, t)
		}
		return c
	}
	c.RatesPerMillion, c.OtherRatesPerMillion = map[accounting.Category]int64{}, r.other
	for cat, rate := range map[accounting.Category]*int64{
		accounting.CategoryInput:      r.input,
		accounting.CategoryOutput:     r.output,
		accounting.CategoryCacheRead:  r.cacheRead,
		accounting.CategoryCacheWrite: r.cacheWrite,
		accounting.CategoryReasoning:  r.reasn,
	} {
		if rate != nil {
			c.RatesPerMillion[cat] = *rate
		}
	}
	return c
}

func (r cardRow) equal(o cardRow) bool {
	eq := func(x, y *int64) bool { return (x == nil && y == nil) || (x != nil && y != nil && *x == *y) }
	return r.source == o.source && r.effectiveFrom.Equal(o.effectiveFrom) &&
		eq(r.input, o.input) && eq(r.output, o.output) &&
		eq(r.cacheRead, o.cacheRead) && eq(r.cacheWrite, o.cacheWrite) && eq(r.reasn, o.reasn) &&
		maps.Equal(r.other, o.other) && reflect.DeepEqual(r.tiers, o.tiers)
}

func storeRateCard(ctx context.Context, tx pgx.Tx, c *accounting.RateCard) error {
	want := rowOf(c)
	tag, err := tx.Exec(ctx, `INSERT INTO rate_cards (provider_kind, model, version, source, effective_from,
			input_nano_per_mtok, output_nano_per_mtok, cache_read_nano_per_mtok, cache_write_nano_per_mtok,
			reasoning_nano_per_mtok, other_nano_per_mtok, prompt_tiers)
		VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12)
		ON CONFLICT (provider_kind, model, version) DO NOTHING`,
		c.ProviderKind, c.Model, c.Version, want.source, want.effectiveFrom,
		want.input, want.output, want.cacheRead, want.cacheWrite, want.reasn, want.other, want.tiers)
	if err != nil {
		return fmt.Errorf("store: %w", err)
	}
	if tag.RowsAffected() == 1 {
		return nil
	}

	var got cardRow
	err = tx.QueryRow(ctx, `SELECT source, effective_from, input_nano_per_mtok, output_nano_per_mtok,
			cache_read_nano_per_mtok, cache_write_nano_per_mtok, reasoning_nano_per_mtok, other_nano_per_mtok,
			prompt_tiers
		FROM rate_cards WHERE provider_kind = $1 AND model = $2 AND version = $3`,
		c.ProviderKind, c.Model, c.Version).Scan(&got.source, &got.effectiveFrom, &got.input, &got.output,
		&got.cacheRead, &got.cacheWrite, &got.reasn, &got.other, &got.tiers)
	if err != nil {
		return fmt.Errorf("read stored card: %w", err)
	}
	if !got.equal(want) {
		return errors.New("a stored card with this version has different rates; " +
			"published versions are immutable, so publish the new rates under a new version")
	}
	return nil
}

func cardName(c *accounting.RateCard) string {
	return fmt.Sprintf("rate card %s/%s version %q", c.ProviderKind, c.Model, c.Version)
}
