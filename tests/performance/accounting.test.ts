import { describe, expect, test } from "bun:test";
import { nano, upstreamCalls } from "../e2e/helpers";
import {
  BASE,
  chat,
  COST_PER_REQUEST,
  friendsPair,
  getShare,
  lendPriced,
  netWith,
  PER_USER_IN_FLIGHT,
  poll,
  shareUsage,
  streamChat,
  TEST_TIMEOUT_MS,
} from "./helpers";

const CONCURRENT = PER_USER_IN_FLIGHT;

describe.skipIf(!BASE)("accounting under concurrent requests", () => {
  test(
    `${CONCURRENT} concurrent stream and non-stream requests record ${CONCURRENT} distinct resolved events that sum into spent and balances`,
    async () => {
      const s = await lendPriced(await friendsPair());
      const borrowerBefore = await netWith(s.borrower, s.lender.id);
      const lenderBefore = await netWith(s.lender, s.borrower.id);

      const half = CONCURRENT / 2;
      const [plain, streams] = await Promise.all([
        Promise.all(Array.from({ length: half }, () => chat(s.borrower.key, s.model))),
        Promise.all(Array.from({ length: half }, () => streamChat(s.borrower.key, s.model))),
      ]);
      expect([...plain, ...streams].map((r) => r.status)).toEqual(Array(CONCURRENT).fill(200));
      expect(streams.filter((r) => !r.done || r.error)).toEqual([]);
      expect(upstreamCalls(s.mock, s.credential)).toHaveLength(CONCURRENT);

      const events = await shareUsage(s.borrower, s.share.id, CONCURRENT);
      expect(events).toHaveLength(CONCURRENT);
      expect(new Set(events.map((e) => e.id)).size).toBe(CONCURRENT);
      expect(events.map((e) => nano(e.cost))).toEqual(Array(CONCURRENT).fill(COST_PER_REQUEST));

      const total = BigInt(CONCURRENT) * COST_PER_REQUEST;
      const share = await poll("share spent to reach the event total", () => getShare(s.lender, s.share.id), (sh) => nano(sh.spent) >= total);
      expect(nano(share.spent)).toBe(total);
      expect(share.requests_used).toBe(CONCURRENT);
      await poll("borrower balance to drop by the event total", () => netWith(s.borrower, s.lender.id), (n) => n === borrowerBefore - total);
      await poll("lender balance to rise by the event total", () => netWith(s.lender, s.borrower.id), (n) => n === lenderBefore + total);
    },
    TEST_TIMEOUT_MS,
  );
});
