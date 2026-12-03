import { describe, expect, test } from "bun:test";
import {
  BASE,
  PRICED_MODEL,
  TEST_TIMEOUT_MS,
  UNPRICED_MODEL,
  chat,
  expectFinal,
  friendsPair,
  lend,
  mockUpstream,
  must,
  newUsageEvent,
  once,
  resolvedUsageEvent,
  upstreamCalls,
  usageIds,
  usd,
} from "./helpers";

const USAGE = { prompt_tokens: 300, completion_tokens: 40 };
const MODELS = [PRICED_MODEL, UNPRICED_MODEL];

describe.skipIf(!BASE)("a model with no rate card", () => {
  const pair = once(friendsPair);

  const refused = once(async () => {
    const p = await pair();
    const mock = await mockUpstream();
    for (const model of MODELS) mock.setScenario(model, { usage: USAGE });
    const lent = await lend(p, MODELS, { models: MODELS, usd_limit: usd(1_000_000_000n) });
    const seen = await usageIds(p.borrower);
    const res = await chat(p.borrower.key, `${lent.share.id}/${UNPRICED_MODEL}`);
    return { ...p, mock, lent, seen, res, forwarded: upstreamCalls(mock, lent.credential).length };
  });

  test(
    "on a share with a usd_limit is 403 pricing_unavailable before upstream",
    async () => {
      const r = await refused();
      expectFinal(r.res, 403, "pricing_unavailable");
      expect(r.forwarded).toBe(0);
    },
    TEST_TIMEOUT_MS,
  );

  test(
    "the refusal records no usage, and a priced model on the same share still works",
    async () => {
      const r = await refused();
      must(await chat(r.borrower.key, `${r.lent.share.id}/${PRICED_MODEL}`), 200, "priced model on the usd_limit share");
      const ev = await resolvedUsageEvent(r.borrower, r.seen, PRICED_MODEL);
      expect(ev.model).toBe(PRICED_MODEL);
      expect(upstreamCalls(r.mock, r.lent.credential)).toHaveLength(1);
    },
    TEST_TIMEOUT_MS,
  );

  test(
    "on a share with only a request_limit is forwarded and recorded as unresolved_pricing",
    async () => {
      const p = await pair();
      const mock = await mockUpstream();
      mock.setScenario(UNPRICED_MODEL, { usage: USAGE });
      const lent = await lend(p, [UNPRICED_MODEL], { models: [UNPRICED_MODEL], request_limit: 5 });
      const seen = await usageIds(p.borrower);
      must(await chat(p.borrower.key, `${lent.share.id}/${UNPRICED_MODEL}`), 200, "unpriced model on the request_limit share");
      expect(upstreamCalls(mock, lent.credential)).toHaveLength(1);
      const ev = await newUsageEvent(p.borrower, seen);
      expect(ev.resolution).toBe("unresolved_pricing");
      expect(ev.cost).toBeUndefined();
    },
    TEST_TIMEOUT_MS,
  );
});
