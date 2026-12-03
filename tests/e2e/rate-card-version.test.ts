import { describe, expect, test } from "bun:test";
import {
  BASE,
  type Json,
  type User,
  TEST_TIMEOUT_MS,
  balances,
  call,
  chat,
  friendsPair,
  lend,
  mockUpstream,
  must,
  nano,
  netWith,
  randomHex,
  resolvedUsageEvent,
  usageEvents,
  usageIds,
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

function loadRateCard(card: Card): void {
  if (!/^ts-test-[a-z0-9-]+$/.test(DB_CONTAINER ?? "")) throw new Error(`not a harness container: ${DB_CONTAINER}`);
  const out = Bun.spawnSync(
    ["timeout", "60", "docker", "exec", "-i", DB_CONTAINER!, "psql", "-X", "-v", "ON_ERROR_STOP=1", "-v", `model=${MODEL}`, "-U", "ts", "-d", "ts"],
    { stdin: new TextEncoder().encode(insertCard(card)), stdout: "pipe", stderr: "pipe" },
  );
  if (out.exitCode !== 0) throw new Error(`psql exited ${out.exitCode}: ${out.stderr.toString().slice(0, 500)}`);
}

async function borrow(borrower: User, shareId: string): Promise<Json> {
  const seen = await usageIds(borrower);
  must(await chat(borrower.key, `${shareId}/${MODEL}`), 200, `chat via ${shareId}`);
  return resolvedUsageEvent(borrower, seen, MODEL);
}

async function expenseFor(user: User, eventId: string): Promise<Json[]> {
  const items = must(await call("GET", "/expenses?limit=100", { session: user.session }), 200, "list expenses").items;
  return items.filter((e: Json) => e.usage_event_id === eventId);
}

describe.skipIf(!BASE || !DB_CONTAINER)("a new rate card version", () => {
  test(
    "applies to later requests and leaves an already priced event's cost and card unchanged",
    async () => {
      loadRateCard(V1);
      const { lender, borrower } = await friendsPair();
      (await mockUpstream()).setScenario(MODEL, { usage: USAGE });
      const { share } = await lend({ lender, borrower }, [MODEL], { models: [MODEL] });

      const first = await borrow(borrower, share.id);
      expect(nano(first.cost)).toBe(cost(V1));
      expect(first.pricing).toMatchObject(pricing(V1));

      loadRateCard(V2);

      const reread = (await usageEvents(borrower)).find((e) => e.id === first.id);
      expect(nano(reread.cost)).toBe(cost(V1));
      expect(reread.pricing).toMatchObject(pricing(V1));
      expect((await expenseFor(borrower, first.id)).map((e) => nano(e.amount))).toEqual([cost(V1)]);
      expect(netWith(await balances(borrower), lender.id)).toBe(-cost(V1));

      const second = await borrow(borrower, share.id);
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
