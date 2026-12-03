import { describe, expect, test } from "bun:test";
import { once, usd } from "../e2e/helpers";
import {
  BASE,
  call,
  createShare,
  errorCodes,
  friendsPair,
  type Json,
  listAll,
  mockProvider,
  must,
  netWith,
  type Pair,
  poll,
  tally,
  TEST_TIMEOUT_MS,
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
    "5 concurrent settlement proposals with one Idempotency-Key (1 original + 4 waiters) create one settlement",
    async () => {
      const p = await pair();
      const note = `perf-idem-${crypto.randomUUID()}`;
      const key = `perf-idem-${crypto.randomUUID()}`;
      const results = await Promise.all(Array.from({ length: 5 }, () => proposeSettlement(p, key, note)));

      expect(tally(results)).toEqual({ 201: 5 });
      expect(results.map((r) => r.body)).toEqual(Array(5).fill(results[0].body));
      const ids = new Set(results.map((r) => r.body?.id));
      expect(ids.size).toBe(1);
      const listed = (await listAll(p.borrower, "/settlements")).filter((s: Json) => s.note === note);
      expect(listed.map((s: Json) => s.id)).toEqual([...ids]);
    },
    TEST_TIMEOUT_MS,
  );

  test(
    "5 concurrent share creations with one Idempotency-Key (1 original + 4 waiters) create one share",
    async () => {
      const p = await pair();
      const { provider } = await mockProvider(p);
      const key = `perf-idem-${crypto.randomUUID()}`;
      // One body for all five: a different ends_at under the same key is a 409 idempotency_conflict.
      const terms = { ends_at: new Date(Date.now() + 3_600_000).toISOString() };
      const results = await Promise.all(Array.from({ length: 5 }, () => createShare(p, provider.id, key, terms)));

      expect(tally(results)).toEqual({ 201: 5 });
      expect(results.map((r) => r.body)).toEqual(Array(5).fill(results[0].body));
      const ids = new Set(results.map((r) => r.body?.id));
      expect(ids.size).toBe(1);
      const listed = (await listAll(p.lender, "/shares")).filter((s: Json) => s.provider?.id === provider.id);
      expect(listed.map((s: Json) => s.id)).toEqual([...ids]);
    },
    TEST_TIMEOUT_MS,
  );

  test(
    "10 concurrent settlement proposals with one Idempotency-Key: past 4 waiters 409 conflict, one settlement",
    async () => {
      const p = await pair();
      const note = `perf-idem-${crypto.randomUUID()}`;
      const key = `perf-idem-${crypto.randomUUID()}`;
      const results = await Promise.all(Array.from({ length: 10 }, () => proposeSettlement(p, key, note)));

      const created = results.filter((r) => r.status === 201).map((r) => r.body);
      const conflicts = errorCodes(results, 409);
      expect(created.length + conflicts.length).toBe(10);
      expect(conflicts).toEqual(Array(conflicts.length).fill("conflict"));
      expect(created).toEqual(Array(created.length).fill(created[0]));
      const listed = (await listAll(p.borrower, "/settlements")).filter((s: Json) => s.note === note);
      expect(listed.map((s: Json) => s.id)).toEqual([created[0]?.id]);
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
