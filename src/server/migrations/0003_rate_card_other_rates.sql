-- 0003_rate_card_other_rates: store rates for provider-specific billable units.
--
-- Some prices are not one of the fixed token categories (Anthropic's 1-hour cache writes,
-- web search requests). Without them a rate card row cannot reproduce the cost of the usage
-- events that reference it. other_nano_per_mtok maps a unit name to nano-USD per million
-- units, e.g. {"cache_write_1h": 6000000000}.
--
-- As with the category columns, a unit that is absent has no published price: usage of it
-- stays unresolved_pricing, never zero. A unit priced at zero is written as 0.
--
-- Each rate must be a plain non-negative integer that fits in bigint, so every stored value
-- decodes into an int64 like the category columns. 1.0 and 1.5 are rejected alike.
--
-- This file is immutable once merged to main. Fix forward with a new numbered migration.

-- A CHECK cannot contain a subquery, so the per-entry test lives in a function. The CASEs
-- fix the evaluation order: jsonb_each errors on a non-object and the numeric cast errors
-- on a non-number, and plain AND/OR give no ordering guarantee.
CREATE FUNCTION rate_card_other_rates_valid(rates jsonb) RETURNS boolean
LANGUAGE sql IMMUTABLE PARALLEL SAFE
RETURN CASE WHEN jsonb_typeof(rates) = 'object' THEN NOT EXISTS (
    SELECT FROM jsonb_each(rates) AS entry (unit, rate)
    WHERE unit = ''
       OR CASE WHEN jsonb_typeof(rate) = 'number'
               THEN rate::text !~ '^[0-9]+$' OR rate::numeric > 9223372036854775807
               ELSE true
          END
) ELSE false END;

ALTER TABLE rate_cards
    ADD COLUMN other_nano_per_mtok jsonb NOT NULL DEFAULT '{}'
    CONSTRAINT rate_cards_other_rates_valid CHECK (rate_card_other_rates_valid(other_nano_per_mtok));
