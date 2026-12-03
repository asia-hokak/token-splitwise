import { describe, expect, test } from "bun:test";
import {
  BASE,
  call,
  createShare,
  friendsPair,
  type Json,
  listAll,
  mockProvider,
  must,
  netWith,
  once,
  type Pair,
  poll,
  tally,
  TEST_TIMEOUT_MS,
  usd,
} from "./helpers";

const SETTLEMENT = 1_000n;

function proposeSettlement(pair: Pair, idempotencyKey: string, note: string) {
  return call("POST", "/settlements", {
    bearer: pair.borrower.bearer,
    headers: { "idempotency-key": idempotencyKey },
    body: { to_user_id: pair.lender.id, amount: usd(SETTLEMENT), note },
  });
}

describe.skipIf(!BASE)("idempotency under concurrent requests", () => {
  const pair = once(friendsPair);

  test(
    "10 concurrent settlement proposals with one Idempotency-Key create one settlement",
    async () => {
      const p = await pair();
      const note = `perf-idem-${crypto.randomUUID()}`;
      const key = `perf-idem-${crypto.randomUUID()}`;
      const results = await Promise.all(Array.from({ length: 10 }, () => proposeSettlement(p, key, note)));

      expect(tally(results)).toEqual({ 201: 10 });
      const ids = new Set(results.map((r) => r.body?.id));
      expect(ids.size).toBe(1);
      const listed = (await listAll(p.borrower, "/settlements")).filter((s: Json) => s.note === note);
      expect(listed.map((s: Json) => s.id)).toEqual([...ids]);
    },
    TEST_TIMEOUT_MS,
  );

  test(
    "10 concurrent share creations with one Idempotency-Key create one share",
    async () => {
      const p = await pair();
      const { provider } = await mockProvider(p);
      const key = `perf-idem-${crypto.randomUUID()}`;
      // One body for all ten: a different ends_at under the same key is a 409 idempotency_conflict.
      const terms = { ends_at: new Date(Date.now() + 3_600_000).toISOString() };
      const results = await Promise.all(Array.from({ length: 10 }, () => createShare(p, provider.id, key, terms)));

      expect(tally(results)).toEqual({ 201: 10 });
      const ids = new Set(results.map((r) => r.body?.id));
      expect(ids.size).toBe(1);
      const listed = (await listAll(p.lender, "/shares")).filter((s: Json) => s.provider?.id === provider.id);
      expect(listed.map((s: Json) => s.id)).toEqual([...ids]);
    },
    TEST_TIMEOUT_MS,
  );

  test(
    "5 concurrent confirms of one settlement: one 200, four 409, balances move once",
    async () => {
      const p = await pair();
      const proposed = must(
        await proposeSettlement(p, `perf-idem-${crypto.randomUUID()}`, `perf-confirm-${crypto.randomUUID()}`),
        201,
        "propose settlement",
      );
      const payerBefore = await netWith(p.borrower, p.lender.id);
      const recipientBefore = await netWith(p.lender, p.borrower.id);

      const results = await Promise.all(
        Array.from({ length: 5 }, () => call("POST", `/settlements/${proposed.id}/confirm`, { bearer: p.lender.bearer })),
      );
      expect(tally(results)).toEqual({ 200: 1, 409: 4 });
      expect(results.find((r) => r.status === 200)?.body?.status).toBe("confirmed");
      const payerAfter = await poll("payer balance to move", () => netWith(p.borrower, p.lender.id), (n) => n !== payerBefore);
      expect(payerAfter).toBe(payerBefore + SETTLEMENT);
      expect(await netWith(p.lender, p.borrower.id)).toBe(recipientBefore - SETTLEMENT);
    },
    TEST_TIMEOUT_MS,
  );
});
