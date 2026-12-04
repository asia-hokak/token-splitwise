-- 0012_rate_card_prompt_tiers: store prompt-length-tiered rate cards, and the tier each
-- usage event was priced at.
--
-- Some official prices depend on how long the prompt is, and a request is valued entirely at
-- the one tier its prompt falls in. prompt_tiers holds such a card; its flat rate columns are
-- then NULL and other_nano_per_mtok is '{}'. A flat card keeps prompt_tiers NULL. The shape:
--
--   {"prompt_counting": "input_and_cache",
--    "tiers": [{"max_prompt_tokens": 100000, "nano_per_mtok": {"input": 100000000, ...},
--               "other_nano_per_mtok": {"cache_write_1h": 200000000, ...}},
--              {"max_prompt_tokens": null, ...}]}
--
-- prompt_counting names the vendor's rule for which tokens make up the prompt. Bounds are
-- inclusive and the last tier has none. As in the flat columns, reasoning billed at the
-- output rate is stored as an explicit reasoning rate, so the row alone reproduces the price.
-- This check makes every value decode; the server rejects a card whose bounds do not
-- increase or whose tiers price different categories, and such a card prices nothing.
--
-- usage_events.rate_card_tier names the tier a resolved event was priced at, e.g. "≤100000"
-- or ">100000"; it is NULL for an event priced from a flat card.
--
-- This file is immutable once merged to main. Fix forward with a new numbered migration.

-- The CASEs fix the evaluation order, as in rate_card_other_rates_valid (0003).
CREATE FUNCTION rate_card_prompt_tiers_valid(doc jsonb) RETURNS boolean
LANGUAGE sql IMMUTABLE PARALLEL SAFE
RETURN CASE WHEN jsonb_typeof(doc) = 'object'
             AND jsonb_typeof(doc -> 'prompt_counting') = 'string'
             AND jsonb_typeof(doc -> 'tiers') = 'array'
       THEN jsonb_array_length(doc -> 'tiers') >= 2 AND NOT EXISTS (
    SELECT FROM jsonb_array_elements(doc -> 'tiers') AS tier
    WHERE CASE WHEN jsonb_typeof(tier) = 'object'
               THEN NOT (rate_card_other_rates_valid(tier -> 'nano_per_mtok')
                         AND rate_card_other_rates_valid(tier -> 'other_nano_per_mtok')
                         AND CASE jsonb_typeof(tier -> 'max_prompt_tokens')
                                 WHEN 'null' THEN true
                                 WHEN 'number' THEN (tier -> 'max_prompt_tokens')::text ~ '^[0-9]+$'
                                     AND (tier -> 'max_prompt_tokens')::numeric <= 9223372036854775807
                                 ELSE false
                             END)
               ELSE true
          END
) ELSE false END;

ALTER TABLE rate_cards
    ALTER COLUMN input_nano_per_mtok DROP NOT NULL,
    ALTER COLUMN output_nano_per_mtok DROP NOT NULL,
    ADD COLUMN prompt_tiers jsonb,
    ADD CONSTRAINT rate_cards_flat_or_tiered CHECK (
        CASE WHEN prompt_tiers IS NULL
             THEN input_nano_per_mtok IS NOT NULL AND output_nano_per_mtok IS NOT NULL
             ELSE num_nonnulls(input_nano_per_mtok, output_nano_per_mtok, cache_read_nano_per_mtok,
                               cache_write_nano_per_mtok, reasoning_nano_per_mtok) = 0
                  AND other_nano_per_mtok = '{}'
                  AND rate_card_prompt_tiers_valid(prompt_tiers)
        END
    );

ALTER TABLE usage_events
    ADD COLUMN rate_card_tier text
    CONSTRAINT usage_events_tier_needs_card
        CHECK (rate_card_tier IS NULL OR rate_card_id IS NOT NULL AND char_length(rate_card_tier) BETWEEN 2 AND 32);
