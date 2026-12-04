import { describe, expect, test } from "bun:test";
import { DEFAULT_USAGE } from "../mocks/upstream";
import { nano, once, upstreamCalls, usd } from "../e2e/helpers";
import {
  BASE,
  call,
  chat,
  COST_PER_REQUEST,
  errorCodes,
  friendsPair,
  getShare,
  lendPriced,
  must,
  openStream,
  PER_USER_IN_FLIGHT,
  poll,
  PRICED_MODEL,
  shareUsage,
  tally,
  TEST_TIMEOUT_MS,
} from "./helpers";

const CONCURRENT = PER_USER_IN_FLIGHT;
const REQUEST_LIMIT = 5;

describe.skipIf(!BASE)("share limits under concurrent requests", () => {
  const pair = once(friendsPair);

  test(
    `${CONCURRENT} concurrent requests on a ${REQUEST_LIMIT}-request share: exactly ${REQUEST_LIMIT} forwarded and billed, ${CONCURRENT - REQUEST_LIMIT} rejected limit_exhausted`,
    async () => {
      const s = await lendPriced(await pair(), { request_limit: REQUEST_LIMIT });
      const results = await Promise.all(Array.from({ length: CONCURRENT }, () => chat(s.borrower.key, s.model)));

      expect(tally(results)).toEqual({ 200: REQUEST_LIMIT, 402: CONCURRENT - REQUEST_LIMIT });
      expect(errorCodes(results, 402)).toEqual(Array(CONCURRENT - REQUEST_LIMIT).fill("limit_exhausted"));
      expect(upstreamCalls(s.mock, s.credential)).toHaveLength(REQUEST_LIMIT);
      const share = await getShare(s.lender, s.share.id);
      expect(share.requests_used).toBe(REQUEST_LIMIT);
      expect(share.status).toBe("exhausted");
      expect(await shareUsage(s.borrower, s.share.id, REQUEST_LIMIT)).toHaveLength(REQUEST_LIMIT);
    },
    TEST_TIMEOUT_MS,
  );

  test(
    `${CONCURRENT} concurrent requests on a USD-capped share never spend past the cap`,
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

  test(
    `a user's stream past ${PER_USER_IN_FLIGHT} in flight is 429 rate_limited with Retry-After, and the slots free once they close`,
    async () => {
      const s = await lendPriced(await pair());
      const hold = new AbortController();
      s.mock.setScenario(PRICED_MODEL, { stallAfterChunks: 1 });
      try {
        const held = await Promise.all(
          Array.from({ length: PER_USER_IN_FLIGHT }, () => openStream(s.borrower.key, s.model, hold.signal)),
        );
        expect(tally(held)).toEqual({ 200: PER_USER_IN_FLIGHT });
        for (const _ of held) await s.mock.waitForStall(PRICED_MODEL);

        const extra = await openStream(s.borrower.key, s.model, hold.signal);
        expect(extra.status).toBe(429);
        expect((await extra.json()).error?.code).toBe("rate_limited");
        expect(extra.headers.get("retry-after")).toMatch(/^[1-9][0-9]*$/);
        expect(extra.headers.get("x-should-retry")).toBeNull();
      } finally {
        hold.abort();
        s.mock.setScenario(PRICED_MODEL, { usage: DEFAULT_USAGE });
      }
      await poll("a request once the held streams close", () => chat(s.borrower.key, s.model), (r) => r.status === 200);
    },
    TEST_TIMEOUT_MS,
  );

  test(
    `the ${PER_USER_IN_FLIGHT}-request in-flight cap is shared by a user's keys: held on one key, a request on another is 429 rate_limited and never forwarded`,
    async () => {
      const s = await lendPriced(await friendsPair());
      const secondKey = must(
        await call("POST", "/me/api-keys", { bearer: s.borrower.bearer, body: { name: "perf second" } }),
        201,
        "create a second proxy key",
      ).secret;
      const hold = new AbortController();
      s.mock.setScenario(PRICED_MODEL, { stallAfterChunks: 1 });
      try {
        const held = await Promise.all(
          Array.from({ length: PER_USER_IN_FLIGHT }, () => openStream(s.borrower.key, s.model, hold.signal)),
        );
        expect(tally(held)).toEqual({ 200: PER_USER_IN_FLIGHT });
        for (const _ of held) await s.mock.waitForStall(PRICED_MODEL);

        const extra = await openStream(secondKey, s.model, hold.signal);
        expect(extra.status).toBe(429);
        expect((await extra.json()).error?.code).toBe("rate_limited");
        expect(extra.headers.get("retry-after")).toMatch(/^[1-9][0-9]*$/);
        expect(extra.headers.get("x-should-retry")).toBeNull();
        expect(upstreamCalls(s.mock, s.credential)).toHaveLength(PER_USER_IN_FLIGHT);
      } finally {
        hold.abort();
        s.mock.setScenario(PRICED_MODEL, { usage: DEFAULT_USAGE });
      }
      await poll("the second key once the held streams close", () => chat(secondKey, s.model), (r) => r.status === 200);
      expect(upstreamCalls(s.mock, s.credential)).toHaveLength(PER_USER_IN_FLIGHT + 1);
    },
    TEST_TIMEOUT_MS,
  );
});
