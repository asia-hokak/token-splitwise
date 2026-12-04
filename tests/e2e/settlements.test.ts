import { describe, expect, test } from "bun:test";
import {
  BASE,
  type HttpResult,
  type Json,
  QUIET_MS,
  TEST_TIMEOUT_MS,
  type User,
  balances,
  call,
  expectRejected,
  friendsPair,
  listed,
  moneyView,
  must,
  nano,
  netWith,
  newUser,
  poll,
  randomHex,
} from "./helpers";

type Decision = "confirm" | "reject";
const DECIDED = { confirm: "confirmed", reject: "rejected" } as const;

const money = (amount: string) => ({ amount, currency: "USD" });

async function friends(): Promise<{ payer: User; recipient: User }> {
  const { borrower, lender } = await friendsPair();
  return { payer: borrower, recipient: lender };
}

function propose(payer: User, to: User, amount: string, key = `e2e-settle-${randomHex(8)}`): Promise<HttpResult> {
  return call("POST", "/settlements", {
    session: payer.session,
    headers: { "idempotency-key": key },
    body: { to_user_id: to.id, amount: money(amount) },
  });
}

function decide(user: User, id: string, decision: Decision): Promise<HttpResult> {
  return call("POST", `/settlements/${id}/${decision}`, { session: user.session });
}

async function settlementAs(user: User, id: string): Promise<Json> {
  return (await listed(user, "/settlements")).find((s) => s.id === id);
}

async function expensesFor(user: User, id: string): Promise<Json[]> {
  return (await listed(user, "/expenses")).filter((e) => e.settlement_id === id);
}

async function notified(user: User, kind: string, id: string): Promise<Json[]> {
  return (await listed(user, "/notifications")).filter((n) => n.kind === kind && n.subject?.type === "settlement" && n.subject.id === id);
}

function awaitNotification(user: User, kind: string, id: string): Promise<Json[]> {
  return poll(
    `${kind} about settlement ${id} for ${user.handle}`,
    () => notified(user, kind, id),
    (n) => n.length > 0,
  );
}

async function ledger(a: User, b: User) {
  return { a: moneyView(await balances(a)), b: moneyView(await balances(b)) };
}

describe.skipIf(!BASE)("settlement state machine", () => {
  // The largest request amount (PositiveMoney), and one that float64 cannot hold (it would read back as 123456789.12345679).
  test.each(["999999999.999999999", "123456789.123456789"])(
    "a %s USD settlement is kept exact, moves nothing while pending and moves both balances by exactly that once confirmed",
    async (amount) => {
      const paid = nano(money(amount));
      const { payer, recipient } = await friends();
      const before = await ledger(payer, recipient);

      const proposed = must(await propose(payer, recipient, amount), 201, "propose settlement");
      expect(proposed.status).toBe("pending");
      expect(proposed.from.id).toBe(payer.id);
      expect(proposed.to.id).toBe(recipient.id);
      expect(nano(proposed.amount)).toBe(paid);
      for (const user of [payer, recipient]) {
        const seen = await settlementAs(user, proposed.id);
        expect(seen?.status).toBe("pending");
        expect(nano(seen.amount)).toBe(paid);
        expect(await expensesFor(user, proposed.id)).toEqual([]);
      }
      await awaitNotification(recipient, "settlement_proposed", proposed.id);
      expect(await ledger(payer, recipient)).toEqual(before);

      const confirmed = must(await decide(recipient, proposed.id, "confirm"), 200, "recipient confirms");
      expect(confirmed.status).toBe("confirmed");
      expect(nano(confirmed.amount)).toBe(paid);
      expect(netWith(await balances(payer), recipient.id)).toBe(paid);
      expect(netWith(await balances(recipient), payer.id)).toBe(-paid);
      for (const user of [payer, recipient]) {
        const posted = await expensesFor(user, proposed.id);
        expect(posted).toHaveLength(1);
        expect(posted[0].kind).toBe("settlement");
        expect(nano(posted[0].amount)).toBe(paid);
        expect(posted[0].debtor.id).toBe(recipient.id);
        expect(posted[0].creditor.id).toBe(payer.id);
      }
      await awaitNotification(payer, "settlement_decided", proposed.id);
    },
    TEST_TIMEOUT_MS,
  );

  test(
    "a rejected settlement moves no balance, posts no expense and notifies the proposer",
    async () => {
      const { payer, recipient } = await friends();
      const before = await ledger(payer, recipient);
      const proposed = must(await propose(payer, recipient, "5.25"), 201, "propose settlement");

      const rejected = must(await decide(recipient, proposed.id, "reject"), 200, "recipient rejects");
      expect(rejected.status).toBe("rejected");
      await awaitNotification(payer, "settlement_decided", proposed.id);
      for (const user of [payer, recipient]) {
        expect((await settlementAs(user, proposed.id))?.status).toBe("rejected");
        expect(await expensesFor(user, proposed.id)).toEqual([]);
      }
      expect(await ledger(payer, recipient)).toEqual(before);
    },
    TEST_TIMEOUT_MS,
  );

  test.each<Decision>(["confirm", "reject"])(
    "on %s, settlement notices go only to the other side: proposed to the recipient, decided to the proposer",
    async (decision) => {
      const { payer, recipient } = await friends();
      const proposed = must(await propose(payer, recipient, "1.5"), 201, "propose settlement");
      await awaitNotification(recipient, "settlement_proposed", proposed.id);
      must(await decide(recipient, proposed.id, decision), 200, `recipient ${decision}s`);
      await awaitNotification(payer, "settlement_decided", proposed.id);
      await Bun.sleep(QUIET_MS);

      const settlementKinds = async (user: User) => (await listed(user, "/notifications")).map((n) => n.kind).filter((kind) => kind.startsWith("settlement_"));
      expect(await settlementKinds(recipient)).toEqual(["settlement_proposed"]);
      expect(await settlementKinds(payer)).toEqual(["settlement_decided"]);
    },
    TEST_TIMEOUT_MS,
  );

  test.each<[Decision, Decision]>([
    ["confirm", "confirm"],
    ["confirm", "reject"],
    ["reject", "confirm"],
    ["reject", "reject"],
  ])(
    "after %s, a second %s is 409 and changes no status, balance, expense or notification",
    async (first, second) => {
      const { payer, recipient } = await friends();
      const proposed = must(await propose(payer, recipient, "7.5"), 201, "propose settlement");
      must(await decide(recipient, proposed.id, first), 200, `first decision: ${first}`);
      await awaitNotification(payer, "settlement_decided", proposed.id);
      const settled = await ledger(payer, recipient);
      const expenses = await expensesFor(payer, proposed.id);

      expect((await decide(recipient, proposed.id, second)).status).toBe(409);
      expect((await settlementAs(payer, proposed.id))?.status).toBe(DECIDED[first]);
      expect(await ledger(payer, recipient)).toEqual(settled);
      expect(await expensesFor(payer, proposed.id)).toEqual(expenses);
      expect(await notified(payer, "settlement_decided", proposed.id)).toHaveLength(1);
    },
    TEST_TIMEOUT_MS,
  );

  test(
    "racing confirm against reject: one 200 and one 409 per settlement, and only a winning confirm posts",
    async () => {
      const { payer, recipient } = await friends();
      const ids: string[] = await Promise.all(
        Array.from({ length: 5 }, async () => must(await propose(payer, recipient, "1"), 201, "propose settlement").id),
      );
      const raced = await Promise.all(
        ids.map(async (id) => {
          const [confirm, reject] = await Promise.all([decide(recipient, id, "confirm"), decide(recipient, id, "reject")]);
          return { id, confirm, reject };
        }),
      );

      let confirmedCount = 0n;
      for (const { id, confirm, reject } of raced) {
        expect([confirm.status, reject.status].sort()).toEqual([200, 409]);
        const won = confirm.status === 200 ? "confirmed" : "rejected";
        expect((confirm.status === 200 ? confirm : reject).body.status).toBe(won);
        expect((await settlementAs(payer, id))?.status).toBe(won);
        expect(await expensesFor(payer, id)).toHaveLength(won === "confirmed" ? 1 : 0);
        if (won === "confirmed") confirmedCount++;
      }
      expect(netWith(await balances(payer), recipient.id)).toBe(confirmedCount * 1_000_000_000n);
      expect(netWith(await balances(recipient), payer.id)).toBe(-confirmedCount * 1_000_000_000n);
    },
    TEST_TIMEOUT_MS,
  );

  test(
    "settling with yourself is 400 validation_failed and creates nothing",
    async () => {
      const user = await newUser();
      expectRejected(await propose(user, user, "1"), 400, "validation_failed");
      expect(await listed(user, "/settlements")).toEqual([]);
    },
    TEST_TIMEOUT_MS,
  );

  test(
    "an Idempotency-Key replayed after confirmation returns the original 201 body and posts nothing again",
    async () => {
      const { payer, recipient } = await friends();
      const key = `e2e-settle-${randomHex(8)}`;
      const proposed = must(await propose(payer, recipient, "2.5", key), 201, "propose settlement");
      must(await decide(recipient, proposed.id, "confirm"), 200, "recipient confirms");
      const settled = await ledger(payer, recipient);

      const replay = must(await propose(payer, recipient, "2.5", key), 201, "replay with the same Idempotency-Key");
      expect(replay).toEqual(proposed);
      expect((await listed(payer, "/settlements")).map((s) => s.id)).toEqual([proposed.id]);
      expect(await expensesFor(payer, proposed.id)).toHaveLength(1);
      expect(await ledger(payer, recipient)).toEqual(settled);
    },
    TEST_TIMEOUT_MS,
  );

  test(
    "an Idempotency-Key reused with a different amount is 409 idempotency_conflict and creates no second settlement",
    async () => {
      const { payer, recipient } = await friends();
      const key = `e2e-settle-${randomHex(8)}`;
      const proposed = must(await propose(payer, recipient, "3", key), 201, "propose settlement");

      expectRejected(await propose(payer, recipient, "4", key), 409, "idempotency_conflict");
      const mine = await listed(payer, "/settlements");
      expect(mine.map((s) => [s.id, nano(s.amount)])).toEqual([[proposed.id, 3_000_000_000n]]);
    },
    TEST_TIMEOUT_MS,
  );

  test(
    "an Idempotency-Key is scoped to the caller: another user's same key creates their own settlement",
    async () => {
      const [first, second] = [await friends(), await friends()];
      const key = `e2e-settle-${randomHex(8)}`;
      const original = must(await propose(first.payer, first.recipient, "6", key), 201, "propose settlement");

      const theirs = must(await propose(second.payer, second.recipient, "6", key), 201, "another user proposes with the same key");
      expect(theirs.id).not.toBe(original.id);
      expect(theirs.from.id).toBe(second.payer.id);
      expect(theirs.to.id).toBe(second.recipient.id);
      expect((await listed(first.payer, "/settlements")).map((s) => s.id)).toEqual([original.id]);
    },
    TEST_TIMEOUT_MS,
  );
});
