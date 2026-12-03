import { describe, expect, test } from "bun:test";
import {
  BASE,
  chat,
  COST_PER_REQUEST,
  errorCodes,
  friendsPair,
  getShare,
  lendPriced,
  nano,
  once,
  poll,
  shareUsage,
  tally,
  TEST_TIMEOUT_MS,
  upstreamCalls,
  usd,
} from "./helpers";

const CONCURRENT = 20;

describe.skipIf(!BASE)("share limits under concurrent requests", () => {
  const pair = once(friendsPair);

  test(
    "20 concurrent requests on a 5-request share: exactly 5 forwarded and billed, 15 rejected limit_exhausted",
    async () => {
      const s = await lendPriced(await pair(), { request_limit: 5 });
      const results = await Promise.all(Array.from({ length: CONCURRENT }, () => chat(s.borrower.key, s.model)));

      expect(tally(results)).toEqual({ 200: 5, 402: 15 });
      expect(errorCodes(results, 402)).toEqual(Array(15).fill("limit_exhausted"));
      expect(upstreamCalls(s.mock, s.credential)).toHaveLength(5);
      const share = await getShare(s.lender, s.share.id);
      expect(share.requests_used).toBe(5);
      expect(share.status).toBe("exhausted");
      expect(await shareUsage(s.borrower, s.share.id, 5)).toHaveLength(5);
    },
    TEST_TIMEOUT_MS,
  );

  test(
    "20 concurrent requests on a USD-capped share never spend past the cap",
    async () => {
      const limit = 5n * COST_PER_REQUEST;
      const s = await lendPriced(await pair(), { usd_limit: usd(limit), max_output_tokens: 5 });
      const results = await Promise.all(
        Array.from({ length: CONCURRENT }, () => chat(s.borrower.key, s.model, { max_tokens: 5 })),
      );
      const admitted = results.filter((r) => r.status === 200).length;

      expect(results.filter((r) => r.status !== 200 && r.status !== 402).map((r) => `${r.status} ${r.text}`)).toEqual([]);
      expect(admitted).toBeGreaterThan(0);
      expect(errorCodes(results, 402)).toEqual(Array(CONCURRENT - admitted).fill("limit_exhausted"));
      expect(upstreamCalls(s.mock, s.credential)).toHaveLength(admitted);

      const events = await shareUsage(s.borrower, s.share.id, admitted);
      expect(events.map((e) => nano(e.cost))).toEqual(Array(admitted).fill(COST_PER_REQUEST));
      const spent = events.reduce((sum, e) => sum + nano(e.cost), 0n);
      const overshoot = spent > limit ? spent - limit : 0n;
      console.log(
        `usd-limit race: limit ${limit} nano-USD, admitted ${admitted}/${CONCURRENT}, spent ${spent} nano-USD, overshoot ${overshoot} nano-USD`,
      );
      await poll("share spent to equal the billed events", () => getShare(s.lender, s.share.id), (sh) => nano(sh.spent) === spent);
      expect(spent).toBeLessThanOrEqual(limit);
    },
    TEST_TIMEOUT_MS,
  );
});
