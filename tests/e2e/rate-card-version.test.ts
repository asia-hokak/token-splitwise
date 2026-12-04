import { describe, expect, test } from "bun:test";
import {
  BASE,
  type Json,
  type User,
  TEST_TIMEOUT_MS,
  balances,
  borrowPriced,
  friendsPair,
  lend,
  listed,
  nano,
  netWith,
  randomHex,
  usageEvents,
} from "./helpers";

const DB_CONTAINER = process.env.TS_E2E_DB_CONTAINER;
// Unique per run so the second card cannot reprice other files' PRICED_MODEL on the same server.
const MODEL = `ts-mock-priced-v2-${randomHex()}`;
const USAGE = { prompt_tokens: 300, completion_tokens: 40 };
const SOURCE = "synthetic-test-fixture";

type Card = {
  version: string;
  effectiveFrom: string;
  input: bigint;
  output: bigint;
  cacheRead: bigint;
  cacheWrite: bigint;
  reasoning: bigint;
};
const V1: Card = {
  version: "synthetic-rcv-1",
  effectiveFrom: "'2000-01-01T00:00:00Z'",
  input: 1_000n,
  output: 2_000n,
  cacheRead: 500n,
  cacheWrite: 1_250n,
  reasoning: 2_000n,
};
const V2: Card = {
  version: "synthetic-rcv-2",
  effectiveFrom: "now()",
  input: 3_000n,
  output: 5_000n,
  cacheRead: 1_500n,
  cacheWrite: 3_750n,
  reasoning: 5_000n,
};

const cost = (card: Card) => BigInt(USAGE.prompt_tokens) * card.input + BigInt(USAGE.completion_tokens) * card.output;
const pricing = (card: Card) => ({ source: SOURCE, version: card.version });

function insertCard(card: Card): string {
  const rates = [card.input, card.output, card.cacheRead, card.cacheWrite, card.reasoning].map((perToken) => perToken * 1_000_000n);
  return `INSERT INTO rate_cards (provider_kind, model, version, source, effective_from,
  input_nano_per_mtok, output_nano_per_mtok, cache_read_nano_per_mtok, cache_write_nano_per_mtok, reasoning_nano_per_mtok)
VALUES ('openai_compatible', :'model', '${card.version}', '${SOURCE}', ${card.effectiveFrom}, ${rates.join(", ")});`;
}

function psql(sql: string, model: string): void {
  if (!/^ts-test-[a-z0-9-]+$/.test(DB_CONTAINER ?? "")) throw new Error(`not a harness container: ${DB_CONTAINER}`);
  const out = Bun.spawnSync(
    ["timeout", "60", "docker", "exec", "-i", DB_CONTAINER!, "psql", "-X", "-v", "ON_ERROR_STOP=1", "-v", `model=${model}`, "-U", "ts", "-d", "ts"],
    { stdin: new TextEncoder().encode(sql), stdout: "pipe", stderr: "pipe" },
  );
  if (out.exitCode !== 0) throw new Error(`psql exited ${out.exitCode}: ${out.stderr.toString().slice(0, 500)}`);
}

function loadRateCard(card: Card): void {
  psql(insertCard(card), MODEL);
}

async function expenseFor(user: User, eventId: string): Promise<Json[]> {
  return (await listed(user, "/expenses")).filter((e) => e.usage_event_id === eventId);
}

describe.skipIf(!BASE || !DB_CONTAINER)("a new rate card version", () => {
  test(
    "applies to later requests and leaves an already priced event's cost and card unchanged",
    async () => {
      loadRateCard(V1);
      const { lender, borrower } = await friendsPair();
      const { share } = await lend({ lender, borrower }, [MODEL], { models: [MODEL] });

      const first = await borrowPriced(borrower, share.id, USAGE, MODEL);
      expect(nano(first.cost)).toBe(cost(V1));
      expect(first.pricing).toMatchObject(pricing(V1));

      loadRateCard(V2);

      const reread = (await usageEvents(borrower)).find((e) => e.id === first.id);
      expect(nano(reread.cost)).toBe(cost(V1));
      expect(reread.pricing).toMatchObject(pricing(V1));
      expect((await expenseFor(borrower, first.id)).map((e) => nano(e.amount))).toEqual([cost(V1)]);
      expect(netWith(await balances(borrower), lender.id)).toBe(-cost(V1));

      const second = await borrowPriced(borrower, share.id, USAGE, MODEL);
      expect(nano(second.cost)).toBe(cost(V2));
      expect(second.pricing).toMatchObject(pricing(V2));

      const after = await usageEvents(borrower);
      expect(after.find((e) => e.id === first.id)).toEqual(reread);
      expect((await expenseFor(borrower, first.id)).map((e) => nano(e.amount))).toEqual([cost(V1)]);
      expect(netWith(await balances(borrower), lender.id)).toBe(-(cost(V1) + cost(V2)));
    },
    TEST_TIMEOUT_MS,
  );
});

const TIERED_MODEL = `ts-mock-tiered-${randomHex()}`;
const TIERED_VERSION = "synthetic-tiered-1";
// Per token: input 1, cache read 3, output 2 nano-USD for prompts up to 1,000 tokens; ten times that above.
const TIERS = JSON.stringify({
  prompt_counting: "input_and_cache",
  tiers: [
    { max_prompt_tokens: 1000, nano_per_mtok: { input: 1_000_000, cache_read: 3_000_000, output: 2_000_000 }, other_nano_per_mtok: {} },
    { max_prompt_tokens: null, nano_per_mtok: { input: 10_000_000, cache_read: 30_000_000, output: 20_000_000 }, other_nano_per_mtok: {} },
  ],
});

describe.skipIf(!BASE || !DB_CONTAINER)("a prompt-tiered rate card", () => {
  test(
    "prices each request wholly at the tier its prompt, cache reads included, falls in and names that tier",
    async () => {
      psql(
        `INSERT INTO rate_cards (provider_kind, model, version, source, effective_from, prompt_tiers)
VALUES ('openai_compatible', :'model', '${TIERED_VERSION}', '${SOURCE}', '2000-01-01T00:00:00Z', '${TIERS}'::jsonb);`,
        TIERED_MODEL,
      );
      const { lender, borrower } = await friendsPair();
      const { share } = await lend({ lender, borrower }, [TIERED_MODEL], { models: [TIERED_MODEL] });

      // 600 input + 400 cache reads is a 1,000-token prompt: 600×1 + 400×3 + 10×2.
      const atBound = await borrowPriced(borrower, share.id, { prompt_tokens: 1000, cached_tokens: 400, completion_tokens: 10 }, TIERED_MODEL);
      expect(nano(atBound.cost)).toBe(1_820n);
      expect(atBound.pricing).toEqual({ source: SOURCE, version: `${TIERED_VERSION}; tier ≤1000` });

      // 601 + 400 = 1,001: every token at the higher tier, 601×10 + 400×30 + 10×20.
      const over = await borrowPriced(borrower, share.id, { prompt_tokens: 1001, cached_tokens: 400, completion_tokens: 10 }, TIERED_MODEL);
      expect(nano(over.cost)).toBe(18_210n);
      expect(over.pricing).toEqual({ source: SOURCE, version: `${TIERED_VERSION}; tier >1000` });
    },
    TEST_TIMEOUT_MS,
  );
});
