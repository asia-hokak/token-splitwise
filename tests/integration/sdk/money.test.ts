import { describe, expect, test } from "bun:test";
import { randomHex } from "../../e2e/helpers";
import { DEFAULT_USAGE, sharedMockUpstream } from "../../mocks/upstream";
import {
  BASE,
  TEST_TIMEOUT_MS,
  befriend,
  fromNano,
  parseAmount,
  poll,
  register,
  step,
  toNano,
  type Member,
  type Money,
} from "./helpers";

// Must match tests/fixtures/rate-card.sql: input 1000 + output 2000 nano-USD per token.
const PRICED_MODEL = "ts-mock-priced";
const COST_NANO = 20_000n;

function exact(money: Money | undefined): bigint {
  if (!money) throw new Error("expected a Money value, got none");
  const nano = toNano(money);
  expect(parseAmount(money.amount)).toBe(nano);
  expect(toNano(fromNano(nano))).toBe(nano);
  return nano;
}

async function balanceWith(member: Member, counterpartyId: string) {
  const summary = await step("get balances", member.client.GET("/balances"));
  const entry = summary.entries.find((e) => e.counterparty.type === "user" && e.counterparty.id === counterpartyId);
  return {
    net: entry ? exact(entry.net) : 0n,
    you_owe: exact(summary.you_owe),
    you_are_owed: exact(summary.you_are_owed),
    unresolved: summary.unresolved_count,
  };
}

async function proxyPriced(borrower: Member, shareId: string): Promise<void> {
  const key = await step("create proxy key", borrower.client.POST("/me/api-keys", { body: { name: "sdk money" } }));
  const res = await fetch(`${BASE}/v1/chat/completions`, {
    method: "POST",
    headers: { authorization: `Bearer ${key.secret}`, "content-type": "application/json" },
    body: JSON.stringify({ model: `${shareId}/${PRICED_MODEL}`, messages: [{ role: "user", content: "sdk ping" }] }),
    signal: AbortSignal.timeout(15_000),
  });
  const text = await res.text();
  if (res.status !== 200) throw new Error(`proxied request: HTTP ${res.status}: ${text.slice(0, 500)}`);
}

describe.skipIf(!BASE)("money through the SDK", () => {
  test(
    "a priced request's cost and balances round-trip exactly, and an SDK-formatted settlement moves balances exactly",
    async () => {
      const mock = await sharedMockUpstream();
      // Other suites share this mock and change the priced model's scenario.
      mock.setScenario(PRICED_MODEL, { usage: DEFAULT_USAGE });
      const [lender, borrower] = [await register(), await register()];
      await befriend(borrower, lender);
      const provider = await step(
        "create provider at the mock",
        lender.client.POST("/providers", {
          body: {
            kind: "openai_compatible",
            display_name: `sdk mock ${randomHex(3)}`,
            base_url: `${mock.url}/v1`,
            credential: `sdk-cred-${crypto.randomUUID()}`,
            models: [PRICED_MODEL],
            visibility: "friends",
          },
        }),
      );
      const share = await step(
        "create share",
        lender.client.POST("/shares", {
          params: { header: { "Idempotency-Key": crypto.randomUUID() } },
          body: {
            provider_id: provider.id,
            grantee: { type: "user", id: borrower.id },
            approval_mode: "auto",
            ends_at: new Date(Date.now() + 3_600_000).toISOString(),
            models: [PRICED_MODEL],
          },
        }),
      );

      await proxyPriced(borrower, share.id);
      const usage = await poll(
        "a resolved usage event",
        () => step("list usage", borrower.client.GET("/usage", { params: { query: { role: "borrower", limit: 100 } } })),
        (page) => page.items.some((e) => e.resolution === "resolved"),
      );
      expect(usage.items).toHaveLength(1);
      expect(exact(usage.items[0]?.cost)).toBe(COST_NANO);
      const lenderUsage = await step("list lender usage", lender.client.GET("/usage", { params: { query: { role: "lender" } } }));
      expect(exact(lenderUsage.items[0]?.cost)).toBe(COST_NANO);

      expect(await balanceWith(borrower, lender.id)).toEqual({ net: -COST_NANO, you_owe: COST_NANO, you_are_owed: 0n, unresolved: 0 });
      expect(await balanceWith(lender, borrower.id)).toEqual({ net: COST_NANO, you_owe: 0n, you_are_owed: COST_NANO, unresolved: 0 });

      // 9 fractional digits: any float or truncation on the way shows up as a wrong balance.
      const paid = 12_345n;
      const amount = fromNano(paid);
      expect(amount).toEqual({ amount: "0.000012345", currency: "USD" });
      const settlement = await step(
        "propose settlement",
        borrower.client.POST("/settlements", {
          params: { header: { "Idempotency-Key": crypto.randomUUID() } },
          body: { to_user_id: lender.id, amount, note: "sdk partial" },
        }),
      );
      expect(exact(settlement.amount)).toBe(paid);
      expect((await balanceWith(borrower, lender.id)).net).toBe(-COST_NANO);

      await step(
        "confirm settlement",
        lender.client.POST("/settlements/{settlementId}/{decision}", {
          params: { path: { settlementId: settlement.id, decision: "confirm" } },
        }),
      );
      const left = COST_NANO - paid;
      expect(await balanceWith(borrower, lender.id)).toEqual({ net: -left, you_owe: left, you_are_owed: 0n, unresolved: 0 });
      expect(await balanceWith(lender, borrower.id)).toEqual({ net: left, you_owe: 0n, you_are_owed: left, unresolved: 0 });
    },
    TEST_TIMEOUT_MS,
  );
});
