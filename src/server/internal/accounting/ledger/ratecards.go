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

type RateCards struct {
	cards []accounting.RateCard
	ids   map[string]string // by versionKey
}

// LoadRateCards stores new cards and fails, storing nothing, on an invalid or duplicate
// card or on a stored version whose rates differ: published versions are immutable.
func LoadRateCards(ctx context.Context, pool *pgxpool.Pool, cards []accounting.RateCard) (*RateCards, error) {
	rc := &RateCards{cards: make([]accounting.RateCard, 0, len(cards)), ids: make(map[string]string, len(cards))}
	byEffective := make(map[string]bool, len(cards))
	for _, c := range cards {
		if err := checkLoadable(&c); err != nil {
			return nil, fmt.Errorf("ledger: %s: %w", cardName(&c), err)
		}
		vk := versionKey(c.ProviderKind, c.Model, c.Version)
		if _, dup := rc.ids[vk]; dup {
			return nil, fmt.Errorf("ledger: %s: duplicate provider kind, model and version", cardName(&c))
		}
		ek := c.ProviderKind + "\x00" + c.Model + "\x00" + strconv.FormatInt(c.EffectiveFrom.UnixMicro(), 10)
		if byEffective[ek] {
			return nil, fmt.Errorf("ledger: %s: another card for this model takes effect at the same time", cardName(&c))
		}
		byEffective[ek] = true
		rc.ids[vk] = ""
		// The caller keeps the input maps; sharing them would let it change prices.
		c.RatesPerMillion = maps.Clone(c.RatesPerMillion)
		c.OtherRatesPerMillion = maps.Clone(c.OtherRatesPerMillion)
		rc.cards = append(rc.cards, c)
	}

	err := storage.WithTx(ctx, pool, func(tx pgx.Tx) error {
		for i := range rc.cards {
			c := &rc.cards[i]
			id, err := storeRateCard(ctx, tx, c)
			if err != nil {
				return fmt.Errorf("ledger: %s: %w", cardName(c), err)
			}
			rc.ids[versionKey(c.ProviderKind, c.Model, c.Version)] = id
		}
		return nil
	})
	if err != nil {
		return nil, err
	}
	return rc, nil
}

// Select never falls back across provider kinds or model aliases: those stay unpriced.
func (rc *RateCards) Select(kind, model string, at time.Time) (card *accounting.RateCard, id string, ok bool) {
	card = accounting.SelectRateCard(rc.cards, kind, model, at)
	if card == nil {
		return nil, "", false
	}
	return card, rc.ids[versionKey(card.ProviderKind, card.Model, card.Version)], true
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

func (a cardRow) equal(b cardRow) bool {
	eq := func(x, y *int64) bool { return (x == nil && y == nil) || (x != nil && y != nil && *x == *y) }
	return a.source == b.source && a.effectiveFrom.Equal(b.effectiveFrom) &&
		a.input == b.input && a.output == b.output &&
		eq(a.cacheRead, b.cacheRead) && eq(a.cacheWrite, b.cacheWrite) && eq(a.reasn, b.reasn) &&
		maps.Equal(a.other, b.other)
}

func storeRateCard(ctx context.Context, tx pgx.Tx, c *accounting.RateCard) (string, error) {
	want := rowOf(c)
	var id string
	err := tx.QueryRow(ctx, `INSERT INTO rate_cards (provider_kind, model, version, source, effective_from,
			input_nano_per_mtok, output_nano_per_mtok, cache_read_nano_per_mtok, cache_write_nano_per_mtok,
			reasoning_nano_per_mtok, other_nano_per_mtok)
		VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11)
		ON CONFLICT (provider_kind, model, version) DO NOTHING
		RETURNING id`,
		c.ProviderKind, c.Model, c.Version, want.source, want.effectiveFrom,
		want.input, want.output, want.cacheRead, want.cacheWrite, want.reasn, want.other).Scan(&id)
	if err == nil {
		return id, nil
	}
	if !errors.Is(err, pgx.ErrNoRows) {
		return "", fmt.Errorf("store: %w", err)
	}

	var got cardRow
	err = tx.QueryRow(ctx, `SELECT id, source, effective_from, input_nano_per_mtok, output_nano_per_mtok,
			cache_read_nano_per_mtok, cache_write_nano_per_mtok, reasoning_nano_per_mtok, other_nano_per_mtok
		FROM rate_cards WHERE provider_kind = $1 AND model = $2 AND version = $3`,
		c.ProviderKind, c.Model, c.Version).Scan(&id, &got.source, &got.effectiveFrom, &got.input, &got.output,
		&got.cacheRead, &got.cacheWrite, &got.reasn, &got.other)
	if err != nil {
		return "", fmt.Errorf("read stored card: %w", err)
	}
	if !got.equal(want) {
		return "", errors.New("a stored card with this version has different rates; " +
			"published versions are immutable, so publish the new rates under a new version")
	}
	return id, nil
}

func versionKey(kind, model, version string) string {
	return kind + "\x00" + model + "\x00" + version
}

func cardName(c *accounting.RateCard) string {
	return fmt.Sprintf("rate card %s/%s version %q", c.ProviderKind, c.Model, c.Version)
}
