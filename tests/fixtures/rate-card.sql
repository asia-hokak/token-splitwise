-- SYNTHETIC rate card, not a real provider price. tests/e2e asserts costs derived from these
-- exact rates (nano-USD per million tokens), so do not change them.
INSERT INTO rate_cards (
    provider_kind, model, version, source, effective_from,
    input_nano_per_mtok, output_nano_per_mtok,
    cache_read_nano_per_mtok, cache_write_nano_per_mtok, reasoning_nano_per_mtok
) VALUES (
    'openai_compatible', 'ts-mock-priced', 'synthetic-v1', 'synthetic-test-fixture', '2000-01-01T00:00:00Z',
    1000000000, 2000000000,
    500000000, 1250000000, 2000000000
);
