import { describe, expect, test } from "bun:test";
import {
  BASE,
  PRICED_MODEL,
  TEST_TIMEOUT_MS,
  balances,
  call,
  chat,
  expectFinal,
  friendsPair,
  lend,
  mockUpstream,
  must,
  nano,
  netWith,
  once,
  poll,
  resolvedUsageEvent,
  upstreamCalls,
  usageEvents,
  usageIds,
  type Json,
  type Pair,
  type ShareTerms,
  type User,
} from "./helpers";

// 300×1000 + 40×2000 nano-USD on the synthetic rate card.
const USAGE = { prompt_tokens: 300, completion_tokens: 40 };
const COST = 380_000n;

async function usageExpenses(user: User, other: User, eventId: string): Promise<Json[]> {
  const items = must(await call("GET", `/expenses?counterparty_id=${other.id}&limit=100`, { session: user.session }), 200, "list expenses").items;
  return items.filter((e: Json) => e.usage_event_id === eventId).map((e: Json) => ({ ...e, amount: nano(e.amount) }));
}

async function ledger(p: Pair, eventId: string) {
  return {
    borrowerNet: netWith(await balances(p.borrower), p.lender.id),
    lenderNet: netWith(await balances(p.lender), p.borrower.id),
    borrowerExpenses: await usageExpenses(p.borrower, p.lender, eventId),
    lenderExpenses: await usageExpenses(p.lender, p.borrower, eventId),
    event: (await usageEvents(p.borrower)).find((e) => e.id === eventId),
  };
}

// A fresh pair, so the one priced request is the whole debt between them.
async function incurThenStop(terms: Partial<ShareTerms>, stop: (p: Pair, lent: Json) => Promise<void>) {
  const p = await friendsPair();
  (await mockUpstream()).setScenario(PRICED_MODEL, { usage: USAGE });
  const lent = await lend(p, [PRICED_MODEL], { models: [PRICED_MODEL], ...terms });
  const seen = await usageIds(p.borrower);
  must(await chat(p.borrower.key, `${lent.share.id}/${PRICED_MODEL}`), 200, "priced request");
  const ev = await resolvedUsageEvent(p.borrower, seen, PRICED_MODEL);
  const before = await poll("the usage to reach both balances", () => ledger(p, ev.id), (l) => l.borrowerNet !== 0n && l.lenderNet !== 0n);
  await stop(p, lent);
  return { p, lent, ev, before, after: await ledger(p, ev.id) };
}

function expectStillBillable(r: Awaited<ReturnType<typeof incurThenStop>>): void {
  expect(nano(r.ev.cost)).toBe(COST);
  expect(r.before.borrowerNet).toBe(-COST);
  expect(r.before.lenderNet).toBe(COST);
  expect(r.before.borrowerExpenses).toEqual([
    expect.objectContaining({ kind: "usage", debtor: expect.objectContaining({ id: r.p.borrower.id }), amount: COST }),
  ]);
  expect(r.before.lenderExpenses).toEqual(r.before.borrowerExpenses);
  expect(r.before.event).toEqual(r.ev);
  expect(r.after).toEqual(r.before);
}

describe.skipIf(!BASE)("usage incurred before a share stops", () => {
  const providerDeleted = once(() =>
    incurThenStop({}, async (p, lent) => {
      must(await call("DELETE", `/providers/${lent.provider.id}`, { session: p.lender.session }), 204, "delete provider");
    }),
  );

  test(
    "stays billable at the same amount after the lender revokes the share",
    async () => {
      const r = await incurThenStop({}, async (p, lent) => {
        expect(must(await call("POST", `/shares/${lent.share.id}/revoke`, { session: p.lender.session }), 200, "revoke").status).toBe("revoked");
      });
      expectStillBillable(r);
    },
    TEST_TIMEOUT_MS,
  );

  test(
    "stays billable at the same amount after the share expires",
    async () => {
      const endsAt = Date.now() + 5_000;
      const r = await incurThenStop({ ends_at: new Date(endsAt).toISOString() }, async (p, lent) => {
        // Expiry is wall-clock time; there is nothing to poll.
        await Bun.sleep(Math.max(0, endsAt + 1_000 - Date.now()));
        expectFinal(await chat(p.borrower.key, `${lent.share.id}/${PRICED_MODEL}`), 403, "share_expired");
      });
      expectStillBillable(r);
    },
    TEST_TIMEOUT_MS,
  );

  test(
    "stays billable at the same amount after the lender deletes the provider",
    async () => {
      expectStillBillable(await providerDeleted());
    },
    TEST_TIMEOUT_MS,
  );

  test(
    "deleting the provider revokes its share for the lender and the borrower",
    async () => {
      const { p, lent } = await providerDeleted();
      for (const user of [p.lender, p.borrower]) {
        expect(must(await call("GET", `/shares/${lent.share.id}`, { session: user.session }), 200, `get share as ${user.handle}`).status).toBe("revoked");
      }
    },
    TEST_TIMEOUT_MS,
  );

  test(
    "a request on a deleted provider's share is refused before upstream",
    async () => {
      const { p, lent } = await providerDeleted();
      const mock = await mockUpstream();
      const forwarded = upstreamCalls(mock, lent.credential).length;
      const res = await chat(p.borrower.key, `${lent.share.id}/${PRICED_MODEL}`);
      // The contract does not yet say whether a revoked share whose provider is gone answers 403 or 404.
      if (res.status === 404) expectFinal(res, 404);
      else expectFinal(res, 403, "share_revoked");
      expect(upstreamCalls(mock, lent.credential)).toHaveLength(forwarded);
    },
    TEST_TIMEOUT_MS,
  );
});
