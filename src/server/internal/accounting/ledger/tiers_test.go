package ledger_test

import (
	"context"
	"reflect"
	"strings"
	"testing"
	"time"

	"github.com/asia-hokak/token-splitwise/server/internal/accounting"
	"github.com/asia-hokak/token-splitwise/server/internal/accounting/ledger"
	"github.com/asia-hokak/token-splitwise/server/internal/management/api"
	"github.com/asia-hokak/token-splitwise/server/internal/storage/storagetest"
)

// Reasoning has an explicit rate so the stored card is field-for-field the same.
func tieredTestCard(version string, from time.Time, scale int64) accounting.RateCard {
	tier := func(maxPrompt, scale int64) accounting.PromptTier {
		return accounting.PromptTier{
			MaxPromptTokens: maxPrompt,
			RatesPerMillion: map[accounting.Category]int64{
				accounting.CategoryInput:     1_000_000 * scale,
				accounting.CategoryOutput:    2_000_000 * scale,
				accounting.CategoryCacheRead: 3_000_000 * scale,
				accounting.CategoryReasoning: 4_000_000 * scale,
			},
			OtherRatesPerMillion: map[string]int64{accounting.OtherWebSearchRequests: 5_000_000 * scale},
		}
	}
	return accounting.RateCard{
		ProviderKind:   "openai_compatible",
		Model:          "tiered",
		Source:         "https://example.test/pricing",
		Version:        version,
		EffectiveFrom:  from,
		PromptCounting: accounting.PromptInputAndCache,
		Tiers:          []accounting.PromptTier{tier(1_000, scale), tier(0, 10*scale)},
	}
}

func TestTieredRateCardRoundTripsThroughTheDatabase(t *testing.T) {
	pool := storagetest.NewDB(t)
	ctx := context.Background()
	t0 := time.Date(2026, 1, 1, 0, 0, 0, 0, time.UTC)
	change := t0.AddDate(0, 6, 0)
	v1, v2 := tieredTestCard("v1", t0, 1), tieredTestCard("v2", change, 2)
	for range 2 {
		if err := ledger.LoadRateCards(ctx, pool, []accounting.RateCard{v1, v2}); err != nil {
			t.Fatal(err)
		}
	}

	usages := []accounting.TokenUsage{
		{Input: 1_000, Output: 1, Reasoning: 1},
		{Input: 999, CacheRead: 2, Output: 1, Other: map[string]int64{accounting.OtherWebSearchRequests: 1}},
	}
	for at, want := range map[time.Time]accounting.RateCard{t0: v1, change.Add(-time.Microsecond): v1, change: v2} {
		got, id, err := ledger.LookupRateCard(ctx, pool, "openai_compatible", "tiered", at)
		if err != nil || got == nil || id == "" {
			t.Fatalf("at %s: lookup = %v, %q, %v", at, got, id, err)
		}
		if !got.EffectiveFrom.Equal(want.EffectiveFrom) {
			t.Errorf("at %s: effective from %s, want %s", at, got.EffectiveFrom, want.EffectiveFrom)
		}
		got.EffectiveFrom = want.EffectiveFrom
		if !reflect.DeepEqual(*got, want) {
			t.Errorf("at %s: stored card\n%+v\nwant\n%+v", at, *got, want)
		}
		for _, u := range usages {
			if a, b := accounting.Price(&u, got), accounting.Price(&u, &want); a.Cost == nil || *a.Cost != *b.Cost || a.Tier != b.Tier {
				t.Errorf("at %s, usage %+v: stored card prices %+v, original %+v", at, u, a, b)
			}
		}
	}

	changed := tieredTestCard("v1", t0, 1)
	changed.Tiers[1].MaxPromptTokens, changed.Tiers[0].MaxPromptTokens = 0, 2_000
	if err := ledger.LoadRateCards(ctx, pool, []accounting.RateCard{changed}); err == nil || !strings.Contains(err.Error(), "immutable") {
		t.Fatalf("err = %v, want a published-version error for a moved tier bound", err)
	}
}

func TestRateCardRowIsFlatOrTiered(t *testing.T) {
	pool := storagetest.NewDB(t)
	ctx := context.Background()
	const tiers = `{"prompt_counting": "input_and_cache", "tiers": [
		{"max_prompt_tokens": 10, "nano_per_mtok": {"input": 1, "output": 2}, "other_nano_per_mtok": {}},
		{"max_prompt_tokens": null, "nano_per_mtok": {"input": 3, "output": 4}, "other_nano_per_mtok": {}}]}`
	insert := func(input, output any, promptTiers any) error {
		_, err := pool.Exec(ctx, `INSERT INTO rate_cards (provider_kind, model, version, source, effective_from,
				input_nano_per_mtok, output_nano_per_mtok, prompt_tiers)
			VALUES ('openai_compatible', 'm', gen_random_uuid()::text, 's', clock_timestamp(), $1, $2, $3::jsonb)`,
			input, output, promptTiers)
		return err
	}
	if err := insert(nil, nil, tiers); err != nil {
		t.Fatalf("tiered row: %v", err)
	}
	for name, row := range map[string][3]any{
		"flat without input":  {nil, 2, nil},
		"tiers beside flat":   {1, 2, tiers},
		"tiers not an object": {nil, nil, `[]`},
		"fractional rate":     {nil, nil, strings.Replace(tiers, `"input": 1`, `"input": 1.5`, 1)},
		"no rates":            {nil, nil, strings.Replace(tiers, `"nano_per_mtok": {"input": 1, "output": 2}, `, ``, 1)},
		"fractional bound":    {nil, nil, strings.Replace(tiers, `10`, `10.5`, 1)},
	} {
		if err := insert(row[0], row[1], row[2]); err == nil || !strings.Contains(err.Error(), "rate_cards_flat_or_tiered") {
			t.Errorf("%s: err = %v, want the rate_cards_flat_or_tiered check", name, err)
		}
	}
}

func TestUsageEventVersionNamesThePromptTier(t *testing.T) {
	f := newFixture(t)
	if err := ledger.LoadRateCards(f.ctx, f.pool, []accounting.RateCard{tieredTestCard("v1", afterSeed.AddDate(0, 0, -1), 1)}); err != nil {
		t.Fatal(err)
	}
	borrower, lender := f.user("borrower"), f.user("lender")
	tieredProvider, flatProvider := f.provider(lender, "openai_compatible"), f.provider(lender, "anthropic")
	tieredShare, flatShare := f.share(tieredProvider, lender, borrower, ""), f.share(flatProvider, lender, borrower, "")

	record := func(input int64) string {
		in := f.usage(tieredProvider, tieredShare, borrower, lender, "", input)
		in.ProviderKind, in.Model = "openai_compatible", "tiered"
		return f.record(in).id
	}
	low, high := record(1_000), record(1_001)
	flat := f.record(f.usage(flatProvider, flatShare, borrower, lender, "", 1)).id

	events, err := f.svc.Usage(f.ctx, borrower, ledger.UsageFilter{}, api.PageParams{Limit: 10})
	if err != nil {
		t.Fatal(err)
	}
	want := map[string]string{low: "v1; tier ≤1000", high: "v1; tier >1000", flat: "anthropic-api-standard; retrieved 2026-12-04"}
	for _, e := range events {
		if e.Pricing == nil || e.Pricing.Version != want[e.ID] {
			t.Errorf("event %s: pricing %+v, want version %q", e.ID, e.Pricing, want[e.ID])
		}
	}
	if len(events) != len(want) {
		t.Fatalf("%d events, want %d", len(events), len(want))
	}
}
