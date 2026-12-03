import { describe, expect, test } from "bun:test";
import type { MockUsage } from "../mocks/upstream";
import {
  BASE,
  INPUT_TOKEN_NANO,
  type Json,
  OUTPUT_TOKEN_NANO,
  type Pair,
  PRICED_MODEL,
  TEST_TIMEOUT_MS,
  type User,
  balances,
  call,
  chat,
  createMockProvider,
  createShare,
  friendsPair,
  mockUpstream,
  must,
  nano,
  netWith,
  newUser,
  resolvedUsageEvent,
  usageEvents,
  usageIds,
} from "./helpers";

const USAGE: MockUsage = { prompt_tokens: 300, completion_tokens: 40 };
const COST = BigInt(USAGE.prompt_tokens) * INPUT_TOKEN_NANO + BigInt(USAGE.completion_tokens) * OUTPUT_TOKEN_NANO;

describe.skipIf(!BASE)("provider subscription", () => {
  async function getProvider(owner: User, id: string): Promise<Json> {
    return must(await call("GET", `/providers/${id}`, { session: owner.session }), 200, "get provider");
  }

  async function listedProvider(owner: User, id: string): Promise<Json> {
    const items = must(await call("GET", "/providers?limit=100", { session: owner.session }), 200, "list providers").items;
    return items.find((p: Json) => p.id === id);
  }

  async function patchProvider(owner: User, id: string, body: Json): Promise<Json> {
    return must(await call("PATCH", `/providers/${id}`, { session: owner.session, body }), 200, `patch provider ${JSON.stringify(body)}`);
  }

  async function lendWith(p: Pair, fields: Json): Promise<{ provider: Json; share: Json }> {
    const { provider } = await createMockProvider(p.lender, [PRICED_MODEL], fields);
    const share = await createShare(p.lender, provider.id, p.borrower, { models: [PRICED_MODEL] });
    return { provider, share };
  }

  async function borrowPriced(p: Pair, shareId: string): Promise<Json> {
    (await mockUpstream()).setScenario(PRICED_MODEL, { usage: USAGE });
    const seen = await usageIds(p.borrower);
    must(await chat(p.borrower.key, `${shareId}/${PRICED_MODEL}`), 200, `chat via ${shareId}`);
    return resolvedUsageEvent(p.borrower, seen, PRICED_MODEL);
  }

  async function subscriptionNow(user: User, ids: string[]): Promise<unknown[]> {
    const events = await usageEvents(user);
    return ids.map((id) => {
      const ev = events.find((e) => e.id === id);
      if (!ev) throw new Error(`usage event ${id} is no longer listed for ${user.handle}`);
      return ev.subscription_equivalent;
    });
  }

  test(
    "a provider created without subscription reports false on create, get and list",
    async () => {
      const owner = await newUser();
      const { provider } = await createMockProvider(owner, [PRICED_MODEL]);
      expect(provider.subscription).toBe(false);
      expect((await getProvider(owner, provider.id)).subscription).toBe(false);
      expect((await listedProvider(owner, provider.id))?.subscription).toBe(false);
    },
    TEST_TIMEOUT_MS,
  );

  test(
    "a provider created with subscription true reports it, and PATCH turns it off and on again",
    async () => {
      const owner = await newUser();
      const { provider } = await createMockProvider(owner, [PRICED_MODEL], { subscription: true });
      expect(provider.subscription).toBe(true);
      expect((await getProvider(owner, provider.id)).subscription).toBe(true);
      expect((await listedProvider(owner, provider.id))?.subscription).toBe(true);

      expect((await patchProvider(owner, provider.id, { subscription: false })).subscription).toBe(false);
      expect((await getProvider(owner, provider.id)).subscription).toBe(false);

      expect((await patchProvider(owner, provider.id, { subscription: true })).subscription).toBe(true);
      expect((await getProvider(owner, provider.id)).subscription).toBe(true);

      expect((await patchProvider(owner, provider.id, { display_name: "e2e renamed" })).subscription).toBe(true);
      expect((await getProvider(owner, provider.id)).subscription).toBe(true);
    },
    TEST_TIMEOUT_MS,
  );

  test.each([
    [true, false],
    [false, true],
  ])(
    "usage admitted while subscription is %p stays so after the lender sets it to %p",
    async (first, second) => {
      const p = await friendsPair();
      const { provider, share } = await lendWith(p, { subscription: first });
      const before = await borrowPriced(p, share.id);
      expect(before.subscription_equivalent).toBe(first);

      expect((await patchProvider(p.lender, provider.id, { subscription: second })).subscription).toBe(second);
      const after = await borrowPriced(p, share.id);
      expect(after.subscription_equivalent).toBe(second);

      expect(await subscriptionNow(p.borrower, [before.id, after.id])).toEqual([first, second]);
    },
    TEST_TIMEOUT_MS,
  );

  test(
    "subscription usage costs and owes exactly what the same usage on an ordinary provider does",
    async () => {
      const p = await friendsPair();
      const subscribed = await lendWith(p, { subscription: true });
      const ordinary = await lendWith(p, {});

      const viaSubscription = await borrowPriced(p, subscribed.share.id);
      expect(viaSubscription.subscription_equivalent).toBe(true);
      expect(nano(viaSubscription.cost)).toBe(COST);
      expect(netWith(await balances(p.borrower), p.lender.id)).toBe(-COST);
      expect(netWith(await balances(p.lender), p.borrower.id)).toBe(COST);

      const viaOrdinary = await borrowPriced(p, ordinary.share.id);
      expect(viaOrdinary.subscription_equivalent).toBe(false);
      expect(nano(viaOrdinary.cost)).toBe(COST);
      expect(netWith(await balances(p.borrower), p.lender.id)).toBe(-2n * COST);
      expect(netWith(await balances(p.lender), p.borrower.id)).toBe(2n * COST);

      const expenses = must(
        await call("GET", `/expenses?counterparty_id=${p.lender.id}&limit=100`, { session: p.borrower.session }),
        200,
        "list expenses",
      ).items;
      const rows = expenses.map((e: Json) => [e.kind, e.usage_event_id, e.debtor.id, e.creditor.id, nano(e.amount)]);
      expect(rows).toHaveLength(2);
      expect(rows).toEqual(
        expect.arrayContaining([
          ["usage", viaSubscription.id, p.borrower.id, p.lender.id, COST],
          ["usage", viaOrdinary.id, p.borrower.id, p.lender.id, COST],
        ]),
      );
    },
    TEST_TIMEOUT_MS,
  );
});
