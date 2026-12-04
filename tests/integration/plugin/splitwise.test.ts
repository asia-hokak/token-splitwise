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
});
