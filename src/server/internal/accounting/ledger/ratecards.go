package ledger

import (
	"context"
	"errors"
	"fmt"
	"maps"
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
func LookupRateCard(ctx context.Context, q storage.Querier, kind, model string, at time.Time) (card *accounting.RateCard, id string, ok bool, err error) {
	var version string
	var row cardRow
	// UNIQUE (provider_kind, model, effective_from) rules out a tie for the latest card.
	err = q.QueryRow(ctx, `SELECT id, version, source, effective_from, input_nano_per_mtok,
			output_nano_per_mtok, cache_read_nano_per_mtok, cache_write_nano_per_mtok,
			reasoning_nano_per_mtok, other_nano_per_mtok
		FROM rate_cards
		WHERE provider_kind = $1 AND model = $2 AND effective_from <= $3
		ORDER BY effective_from DESC
		LIMIT 1`, kind, model, at).Scan(&id, &version, &row.source, &row.effectiveFrom, &row.input,
		&row.output, &row.cacheRead, &row.cacheWrite, &row.reasn, &row.other)
	if errors.Is(err, pgx.ErrNoRows) {
		return nil, "", false, nil
	}
	if err != nil {
		return nil, "", false, fmt.Errorf("ledger: look up rate card: %w", err)
	}
	c := row.card(kind, model, version)
	return &c, id, true, nil
}

func checkLoadable(c *accounting.RateCard) error {
	if err := c.Validate(); err != nil {
		return err
	}
	if _, ok := c.RatesPerMillion[accounting.CategoryInput]; !ok {
		return errors.New("input rate is required")
	}
	if _, ok := c.RatesPerMillion[accounting.CategoryOutput]; !ok {
		return errors.New("output rate is required")
	}
	// timestamptz keeps microseconds; finer times would not match the stored card on reload.
	if c.EffectiveFrom.Truncate(time.Microsecond) != c.EffectiveFrom {
		return errors.New("effective-from time has sub-microsecond precision")
	}
	return nil
}

// cardRow is the rate_cards form of a card; a nil rate is an unpriced category.
type cardRow struct {
	source                       string
	effectiveFrom                time.Time
	input, output                int64
	cacheRead, cacheWrite, reasn *int64
	other                        map[string]int64
}

func rowOf(c *accounting.RateCard) cardRow {
	rate := func(cat accounting.Category) *int64 {
		if r, ok := c.RatesPerMillion[cat]; ok {
			return &r
		}
		return nil
	}
	row := cardRow{
		source:        c.Source,
		effectiveFrom: c.EffectiveFrom,
		input:         c.RatesPerMillion[accounting.CategoryInput],
		output:        c.RatesPerMillion[accounting.CategoryOutput],
		cacheRead:     rate(accounting.CategoryCacheRead),
		cacheWrite:    rate(accounting.CategoryCacheWrite),
		reasn:         rate(accounting.CategoryReasoning),
		other:         maps.Clone(c.OtherRatesPerMillion),
	}
	// Store the rate reasoning is billed at, so the row alone reproduces the price.
	if c.ReasoningAtOutputRate {
		output := row.output
		row.reasn = &output
	}
	if row.other == nil {
		row.other = map[string]int64{}
	}
	return row
}

func (r cardRow) card(kind, model, version string) accounting.RateCard {
	rates := map[accounting.Category]int64{
		accounting.CategoryInput:  r.input,
		accounting.CategoryOutput: r.output,
	}
	for cat, rate := range map[accounting.Category]*int64{
		accounting.CategoryCacheRead:  r.cacheRead,
		accounting.CategoryCacheWrite: r.cacheWrite,
		accounting.CategoryReasoning:  r.reasn,
	} {
		if rate != nil {
			rates[cat] = *rate
		}
	}
	return accounting.RateCard{
		ProviderKind:         kind,
		Model:                model,
		Source:               r.source,
		Version:              version,
		EffectiveFrom:        r.effectiveFrom,
		RatesPerMillion:      rates,
		OtherRatesPerMillion: r.other,
	}
}

func (r cardRow) equal(o cardRow) bool {
	eq := func(x, y *int64) bool { return (x == nil && y == nil) || (x != nil && y != nil && *x == *y) }
	return r.source == o.source && r.effectiveFrom.Equal(o.effectiveFrom) &&
		r.input == o.input && r.output == o.output &&
		eq(r.cacheRead, o.cacheRead) && eq(r.cacheWrite, o.cacheWrite) && eq(r.reasn, o.reasn) &&
		maps.Equal(r.other, o.other)
}

func storeRateCard(ctx context.Context, tx pgx.Tx, c *accounting.RateCard) error {
	want := rowOf(c)
	tag, err := tx.Exec(ctx, `INSERT INTO rate_cards (provider_kind, model, version, source, effective_from,
			input_nano_per_mtok, output_nano_per_mtok, cache_read_nano_per_mtok, cache_write_nano_per_mtok,
			reasoning_nano_per_mtok, other_nano_per_mtok)
		VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11)
		ON CONFLICT (provider_kind, model, version) DO NOTHING`,
		c.ProviderKind, c.Model, c.Version, want.source, want.effectiveFrom,
		want.input, want.output, want.cacheRead, want.cacheWrite, want.reasn, want.other)
	if err != nil {
		return fmt.Errorf("store: %w", err)
	}
	if tag.RowsAffected() == 1 {
		return nil
	}

	var got cardRow
	err = tx.QueryRow(ctx, `SELECT source, effective_from, input_nano_per_mtok, output_nano_per_mtok,
			cache_read_nano_per_mtok, cache_write_nano_per_mtok, reasoning_nano_per_mtok, other_nano_per_mtok
		FROM rate_cards WHERE provider_kind = $1 AND model = $2 AND version = $3`,
		c.ProviderKind, c.Model, c.Version).Scan(&got.source, &got.effectiveFrom, &got.input, &got.output,
		&got.cacheRead, &got.cacheWrite, &got.reasn, &got.other)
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
