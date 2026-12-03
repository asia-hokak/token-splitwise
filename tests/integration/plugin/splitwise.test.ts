import { beforeAll, describe, expect, test } from "bun:test";
import {
  type Json,
  type Pair,
  PRICED_MODEL,
  TEST_TIMEOUT_MS,
  balances,
  call,
  chat,
  friendsPair,
  lend,
  mockUpstream,
  moneyView,
  must,
  nano,
  netWith,
  resolvedUsageEvent,
  usageIds,
} from "../../e2e/helpers";
import { slash } from "./helpers";

// tests/fixtures/rate-card.sql: 120 input tokens at 1000 + 30 output at 2000 nano-USD.
const USAGE = { prompt_tokens: 120, completion_tokens: 30 };
const COST_NANO = 180_000n;
const COST_TEXT = "$0.00018";

// Ordered: the steps run up, record and confirm one debt.
describe.skipIf(!process.env.TS_E2E_BASE_URL)("/splitwise against the server", () => {
  let pair: Pair;
  let lenderName: string;
  let borrowerName: string;
  let settlement: Json;

  beforeAll(async () => {
    const mock = await mockUpstream();
    mock.setScenario(PRICED_MODEL, { usage: USAGE });
    pair = await friendsPair();
    lenderName = `E2E ${pair.lender.handle}`;
    borrowerName = `E2E ${pair.borrower.handle}`;
    const { share } = await lend(pair, [PRICED_MODEL], { models: [PRICED_MODEL] });
    const seen = await usageIds(pair.borrower);
    must(await chat(pair.borrower.key, `${share.id}/${PRICED_MODEL}`), 200, "chat through the share");
    expect(nano((await resolvedUsageEvent(pair.borrower, seen, PRICED_MODEL)).cost)).toBe(COST_NANO);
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
      const tui = await slash(pair.lender, "splitwise", ["Settlements", `${borrowerName} paid you ${COST_TEXT}`, "Confirm"]);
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
