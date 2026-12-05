import { beforeAll, describe, expect, test } from "bun:test";
import {
  BASE,
  borrowPriced,
  type Json,
  type Pair,
  PRICED_MODEL,
  TEST_TIMEOUT_MS,
  balances,
  call,
  createGroup,
  createMockProvider,
  createShare,
  friendsPair,
  lend,
  listed,
  moneyView,
  must,
  nano,
  netWith,
  randomHex,
} from "../../e2e/helpers";
import { LIST_LIMIT } from "../../../src/opencode-plugin/src/splitwise";
import { selectOptions, slash } from "./helpers";

// tests/fixtures/rate-card.sql: 120 input tokens at 1000 + 30 output at 2000 nano-USD.
const USAGE = { prompt_tokens: 120, completion_tokens: 30 };
const COST_NANO = 180_000n;
const COST_TEXT = "$0.00018";

// Ordered: the steps run up, record and confirm one debt.
describe.skipIf(!BASE)("/splitwise against the server", () => {
  let pair: Pair;
  let lenderName: string;
  let borrowerName: string;
  let settlement: Json;

  beforeAll(async () => {
    pair = await friendsPair();
    lenderName = `E2E ${pair.lender.handle}`;
    borrowerName = `E2E ${pair.borrower.handle}`;
    const { share } = await lend(pair, [PRICED_MODEL], { models: [PRICED_MODEL] });
    expect(nano((await borrowPriced(pair.borrower, share.id, USAGE)).cost)).toBe(COST_NANO);
  });

  test(
    "Balances shows the exact amount the borrower owes",
    async () => {
      const tui = await slash(pair.borrower, "splitwise", ["Balances"]);
      expect(tui.shown.at(-1)).toEqual({
        kind: "alert",
        title: "Balances",
        message: [
          `Total balance: you owe ${COST_TEXT}`,
          `You owe: ${COST_TEXT}`,
          "You are owed: $0.00",
          "",
          "Friends",
          `  ${lenderName}: you owe ${COST_TEXT}`,
        ].join("\n"),
      });
    },
    TEST_TIMEOUT_MS,
  );

  test(
    "Settle up records a pending payment of the typed amount to the lender",
    async () => {
      const tui = await slash(pair.borrower, "splitwise", ["Settle up", lenderName, "0.00018", true]);
      expect(tui.toasts.map((t) => t.title)).toEqual(["Payment recorded"]);

      const pending = must(await call("GET", "/settlements", { session: pair.lender.session }), 200, "list settlements").items;
      expect(pending).toHaveLength(1);
      [settlement] = pending;
      expect(settlement.status).toBe("pending");
      expect(settlement.from.id).toBe(pair.borrower.id);
      expect(settlement.to.id).toBe(pair.lender.id);
      expect(nano(settlement.amount)).toBe(COST_NANO);
      expect(netWith(await balances(pair.borrower), pair.lender.id)).toBe(-COST_NANO);
    },
    TEST_TIMEOUT_MS,
  );

  test(
    "the lender confirms it under Settlements and both balances end at zero",
    async () => {
      const tui = await slash(pair.lender, "splitwise", ["Settlements", `${COST_TEXT} from ${borrowerName}`, "Confirm"]);
      expect(tui.toasts.map((t) => t.message)).toEqual([`Confirmed: ${borrowerName} paid you ${COST_TEXT}.`]);
      const settlements = must(await call("GET", "/settlements", { session: pair.lender.session }), 200, "list settlements").items;
      expect(settlements.map((s: Json) => [s.id, s.status])).toEqual([[settlement.id, "confirmed"]]);

      for (const user of [pair.borrower, pair.lender]) {
        expect(moneyView(await balances(user))).toEqual({ total: 0n, you_owe: 0n, you_are_owed: 0n, entries: [] });
      }
      const after = await slash(pair.borrower, "splitwise", ["Balances"]);
      expect(after.shown.at(-1)?.message).toBe(
        ["Total balance: settled up", "You owe: $0.00", "You are owed: $0.00", "", "You are all settled up."].join("\n"),
      );
    },
    TEST_TIMEOUT_MS,
  );
});

// Ordered: a group share runs up a group debt that is settled in the group, then read as Activity.
describe.skipIf(!BASE)("/splitwise group settle and Activity against the server", () => {
  const groupName = `E2E group ${randomHex(3)}`;
  let pair: Pair;
  let group: Json;
  let lenderName: string;
  let borrowerName: string;
  let settlement: Json;

  beforeAll(async () => {
    pair = await friendsPair();
    lenderName = `E2E ${pair.lender.handle}`;
    borrowerName = `E2E ${pair.borrower.handle}`;
    group = await createGroup(pair.lender, [pair.borrower], groupName);
    const { provider } = await createMockProvider(pair.lender, [PRICED_MODEL]);
    const share = await createShare(pair.lender, provider.id, { groupId: group.id }, { models: [PRICED_MODEL] });
    expect(nano((await borrowPriced(pair.borrower, share.id, USAGE)).cost)).toBe(COST_NANO);
    expect(netWith(await balances(pair.borrower), group.id, "group")).toBe(-COST_NANO);
  });

  test(
    "the debtor records a payment to the lender in the group with its group_id",
    async () => {
      const tui = await slash(pair.borrower, "splitwise", ["Settle up", groupName, lenderName, "0.00018", true]);
      expect(selectOptions(tui.shown, "Settle up with").map((o) => [o.title, o.description])).toEqual([
        [groupName, `group · you owe ${COST_TEXT}`],
      ]);
      expect(tui.toasts.map((t) => t.message)).toEqual([
        `Recorded ${COST_TEXT} paid to ${lenderName} in ${groupName}. Balances change once ${lenderName} confirms.`,
      ]);

      [settlement] = must(await call("GET", "/settlements", { session: pair.lender.session }), 200, "list settlements").items;
      expect([settlement.status, settlement.group_id, settlement.from.id, settlement.to.id]).toEqual([
        "pending",
        group.id,
        pair.borrower.id,
        pair.lender.id,
      ]);
      expect(nano(settlement.amount)).toBe(COST_NANO);
      expect(netWith(await balances(pair.borrower), group.id, "group")).toBe(-COST_NANO);
    },
    TEST_TIMEOUT_MS,
  );

  test(
    "the creditor confirms it under Settlements and the group balance ends at zero",
    async () => {
      const tui = await slash(pair.lender, "splitwise", ["Settlements", `${COST_TEXT} from ${borrowerName}`, "Confirm"]);
      expect(selectOptions(tui.shown, "Settlements")[0]?.description).toBe(`confirm or reject · Group: ${groupName}`);
      expect(tui.toasts.map((t) => t.message)).toEqual([`Confirmed: ${borrowerName} paid you ${COST_TEXT}.`]);
      for (const user of [pair.borrower, pair.lender]) {
        expect(moneyView(await balances(user))).toEqual({ total: 0n, you_owe: 0n, you_are_owed: 0n, entries: [] });
      }
    },
    TEST_TIMEOUT_MS,
  );

  test(
    "Activity lists the settlement notices newest first and marks none read",
    async () => {
      const unreadIds = async (user: Pair["lender"]) => (await listed(user, "/notifications?unread=true")).map((n) => n.id);
      const before = await unreadIds(pair.borrower);
      const decided = (await listed(pair.borrower, "/notifications")).find((n) => n.kind === "settlement_decided");
      expect(decided?.title).toBe("Payment confirmed");

      const borrower = await slash(pair.borrower, "splitwise", ["Activity", undefined]);
      const rows = selectOptions(borrower.shown, "Activity");
      expect(rows[0]).toMatchObject({ title: "Payment confirmed", description: decided.body });
      expect(decided.body).toContain(lenderName);
      expect(await unreadIds(pair.borrower)).toEqual(before);

      const lender = await slash(pair.lender, "splitwise", ["Activity", undefined]);
      expect(selectOptions(lender.shown, "Activity").map((o) => o.title)).toContain("Payment to confirm");
    },
    TEST_TIMEOUT_MS,
  );

  test(
    "Settlements offers a payment awaiting you from behind a full page of newer ones, and confirms it",
    async () => {
      const { lender: payee, borrower: payer } = await friendsPair();
      const pay = async (from: Pair["lender"], to: Pair["lender"], amount: string) =>
        must(
          await call("POST", "/settlements", {
            session: from.session,
            headers: { "idempotency-key": crypto.randomUUID() },
            body: { to_user_id: to.id, amount: { amount, currency: "USD" } },
          }),
          201,
          "record a payment",
        );
      const oldest = await pay(payer, payee, "1.25");
      for (let i = 0; i < LIST_LIMIT; i++) await pay(payee, payer, "0.01");
      const firstPage = must(await call("GET", `/settlements?limit=${LIST_LIMIT}`, { session: payee.session }), 200, "list settlements");
      expect(firstPage.items.map((s: Json) => s.id)).not.toContain(oldest.id);

      const payerName = `E2E ${payer.handle}`;
      const tui = await slash(payee, "splitwise", ["Settlements", `$1.25 from ${payerName}`, "Confirm"]);
      const rows = selectOptions(tui.shown, "Settlements");
      expect(rows).toHaveLength(LIST_LIMIT + 1);
      expect(rows[0]?.title).toBe(`$1.25 from ${payerName}`);
      expect(tui.toasts.map((t) => t.message)).toEqual([`Confirmed: ${payerName} paid you $1.25.`]);
      const all = must(await call("GET", "/settlements?limit=100", { session: payee.session }), 200, "list settlements").items;
      expect(all.find((s: Json) => s.id === oldest.id)?.status).toBe("confirmed");
    },
    TEST_TIMEOUT_MS,
  );

  test(
    "a payee keeps a payment pending with Cancel, the first row of the reject select, then rejects it",
    async () => {
      const { lender: payee, borrower: payer } = await friendsPair();
      const paid = must(
        await call("POST", "/settlements", {
          session: payer.session,
          headers: { "idempotency-key": crypto.randomUUID() },
          body: { to_user_id: payee.id, amount: { amount: "1.25", currency: "USD" } },
        }),
        201,
        "record a payment",
      );
      const status = async () =>
        must(await call("GET", "/settlements?limit=100", { session: payee.session }), 200, "list settlements").items.find(
          (s: Json) => s.id === paid.id,
        )?.status;
      const payerName = `E2E ${payer.handle}`;
      const row = `$1.25 from ${payerName}`;

      const kept = await slash(payee, "splitwise", ["Settlements", row, "Reject", "Cancel"]);
      expect(kept.shown.at(-1)?.title).toBe(
        `Reject ${payerName}'s payment of $1.25?\nBalances stay as they are and ${payerName} is notified. This cannot be undone.`,
      );
      expect(kept.shown.at(-1)?.options?.map((o) => o.title)).toEqual(["Cancel", "Reject payment"]);
      expect(kept.toasts).toEqual([]);
      expect(await status()).toBe("pending");

      const rejected = await slash(payee, "splitwise", ["Settlements", row, "Reject", "Reject payment"]);
      expect(rejected.toasts.map((t) => t.message)).toEqual([`Rejected ${payerName}'s payment of $1.25.`]);
      expect(await status()).toBe("rejected");
    },
    TEST_TIMEOUT_MS,
  );
});
