import { describe, expect, test } from "bun:test";
import type { MockUsage } from "../mocks/upstream";
import {
  BASE,
  type Json,
  expectNotCountedAsZero,
  PRICED_MODEL,
  QUIET_MS,
  RATE_CARD,
  TEST_TIMEOUT_MS,
  type User,
  balances,
  befriend,
  call,
  chat,
  createMockProvider,
  createShare,
  expectRejected,
  friendsPair,
  lend,
  listed,
  mockUpstream,
  moneyView,
  must,
  nano,
  netWith,
  newUser,
  newUsageEvent,
  once,
  openStream,
  poll,
  randomHex,
  readSSE,
  resolvedUsageEvent,
  UNPRICED_MODEL,
  upstreamCalls,
  usageEvents,
  usageIds,
  usd,
  within,
} from "./helpers";

// OpenAI semantics: prompt includes cached, completion includes reasoning.
const MIXED_USAGE: MockUsage = { prompt_tokens: 1000, cached_tokens: 200, completion_tokens: 500, reasoning_tokens: 100 };
const MIXED_TOKENS = { input: 800, cache_read: 200, cache_write: 0, output: 400, reasoning: 100 };
// 300×1000 + 40×2000 nano-USD
const SMALL_USAGE: MockUsage = { prompt_tokens: 300, completion_tokens: 40 };
const SLOW_MODEL = "e2e-order-slow";
const FAST_MODEL = "e2e-order-fast";
const FILTER_MODEL = "e2e-usage-filter";
const NO_BALANCE = { total: 0n, you_owe: 0n, you_are_owed: 0n, entries: [] };

describe.skipIf(!BASE)("accounting", () => {
  const pair = once(friendsPair);

  async function borrowOnce(model: string, usage: MockUsage | null, stream = false) {
    const p = await pair();
    const mock = await mockUpstream();
    const lent = await lend(p, [model], { models: [model] });
    // Scenarios are keyed by model; safe to set per request because bun runs tests serially.
    mock.setScenario(model, { usage });
    const seen = await usageIds(p.borrower);
    const id = `${lent.share.id}/${model}`;
    if (stream) {
      const controller = new AbortController();
      try {
        const res = await openStream(p.borrower.key, id, controller.signal);
        expect(res.status).toBe(200);
        const result = await within(readSSE(res), 15_000, "the stream to end");
        expect(result.done).toBe(true);
      } finally {
        controller.abort();
      }
    } else {
      must(await chat(p.borrower.key, id), 200, `chat via ${id}`);
    }
    return { ...p, lent, seen, forwarded: upstreamCalls(mock, lent.credential) };
  }

  async function borrowPriced(borrower: User, shareId: string, usage: MockUsage): Promise<bigint> {
    (await mockUpstream()).setScenario(PRICED_MODEL, { usage });
    const seen = await usageIds(borrower);
    must(await chat(borrower.key, `${shareId}/${PRICED_MODEL}`), 200, `chat via ${shareId}`);
    return nano((await resolvedUsageEvent(borrower, seen, PRICED_MODEL)).cost);
  }

  async function settle(from: User, to: User, body: Json): Promise<void> {
    const proposed = must(
      await call("POST", "/settlements", {
        session: from.session,
        headers: { "idempotency-key": crypto.randomUUID() },
        body: { to_user_id: to.id, ...body },
      }),
      201,
      "propose settlement",
    );
    must(await call("POST", `/settlements/${proposed.id}/confirm`, { session: to.session }), 200, "recipient confirms");
  }

  async function confirmedSettlementsNano(from: User, to: User): Promise<bigint> {
    const items = must(await call("GET", "/settlements?limit=100", { session: from.session }), 200, "list settlements").items;
    return items
      .filter((s: Json) => s.status === "confirmed" && s.from.id === from.id && s.to.id === to.id)
      .reduce((sum: bigint, s: Json) => sum + nano(s.amount), 0n);
  }

  test(
    "a borrowed request records disjoint token categories, the rate-card cost and the parties",
    async () => {
      const { borrower, lender, lent, seen } = await borrowOnce(PRICED_MODEL, MIXED_USAGE);
      const ev = await resolvedUsageEvent(borrower, seen, PRICED_MODEL);
      expect(ev.tokens).toMatchObject(MIXED_TOKENS);
      // 800×1000 + 200×500 + 0×1250 + 400×2000 + 100×2000 nano-USD = "0.0019"
      expect(nano(ev.cost)).toBe(1_900_000n);
      expect(ev.pricing).toMatchObject(RATE_CARD);
      expect(ev.model).toBe(PRICED_MODEL);
      expect(ev.own_resource).toBe(false);
      expect(ev.share_id).toBe(lent.share.id);
      expect(ev.provider_id).toBe(lent.provider.id);
      expect(ev.borrower.id).toBe(borrower.id);
      expect(ev.lender.id).toBe(lender.id);
    },
    TEST_TIMEOUT_MS,
  );

  test(
    "a borrowed stream request asks upstream for usage and records it",
    async () => {
      const { borrower, seen, forwarded } = await borrowOnce(PRICED_MODEL, { prompt_tokens: 300, completion_tokens: 40 }, true);
      expect(forwarded).toHaveLength(1);
      expect((forwarded[0].body as Json).stream_options?.include_usage).toBe(true);
      const ev = await resolvedUsageEvent(borrower, seen, PRICED_MODEL);
      expect(ev.tokens).toMatchObject({ input: 300, cache_read: 0, cache_write: 0, output: 40, reasoning: 0 });
      // 300×1000 + 40×2000 nano-USD
      expect(nano(ev.cost)).toBe(380_000n);
    },
    TEST_TIMEOUT_MS,
  );

  test(
    "balances equal resolved costs minus confirmed settlements, mirrored between borrower and lender",
    async () => {
      const { borrower, lender, seen } = await borrowOnce(PRICED_MODEL, MIXED_USAGE);
      await resolvedUsageEvent(borrower, seen, PRICED_MODEL);
      const costs = (await usageEvents(borrower))
        .filter((e) => e.resolution === "resolved" && e.lender.id === lender.id)
        .reduce((sum: bigint, e) => sum + nano(e.cost), 0n);
      const owed = costs - (await confirmedSettlementsNano(borrower, lender));
      expect(owed).toBeGreaterThan(0n);

      const a = await balances(borrower);
      expect(netWith(a, lender.id)).toBe(-owed);
      expect(nano(a.you_owe)).toBe(owed);
      expect(nano(a.you_are_owed)).toBe(0n);
      expect(nano(a.total)).toBe(-owed);

      const b = await balances(lender);
      expect(netWith(b, borrower.id)).toBe(owed);
      expect(nano(b.you_are_owed)).toBe(owed);
      expect(nano(b.you_owe)).toBe(0n);
      expect(nano(b.total)).toBe(owed);
    },
    TEST_TIMEOUT_MS,
  );

  test(
    "a settlement is idempotent, pending until confirmed, and confirming the full debt nets both sides to zero",
    async () => {
      const { borrower, lender, seen } = await borrowOnce(PRICED_MODEL, MIXED_USAGE);
      await resolvedUsageEvent(borrower, seen, PRICED_MODEL);
      const before = await balances(borrower);
      const owed = -netWith(before, lender.id);
      expect(owed).toBeGreaterThan(0n);

      const note = `e2e-settle-${randomHex()}`;
      const propose = () =>
        call("POST", "/settlements", {
          session: borrower.session,
          headers: { "idempotency-key": `e2e-idem-${note}` },
          body: { to_user_id: lender.id, amount: usd(owed), note },
        });
      const proposed = must(await propose(), 201, "propose settlement");
      expect(proposed.status).toBe("pending");
      expect(moneyView(await balances(borrower))).toEqual(moneyView(before));

      // Contract: a retry "returns the original result".
      const retried = must(await propose(), 201, "retry settlement with the same Idempotency-Key");
      expect(retried.id).toBe(proposed.id);
      const listed = must(await call("GET", "/settlements?limit=100", { session: borrower.session }), 200, "list settlements").items;
      expect(listed.filter((s: Json) => s.note === note)).toHaveLength(1);

      const confirmed = must(
        await call("POST", `/settlements/${proposed.id}/confirm`, { session: lender.session }),
        200,
        "recipient confirms",
      );
      expect(confirmed.status).toBe("confirmed");
      expect(netWith(await balances(borrower), lender.id)).toBe(0n);
      expect(netWith(await balances(lender), borrower.id)).toBe(0n);
    },
    TEST_TIMEOUT_MS,
  );

  test(
    "reciprocal usage nets into one balance per friend, and settling the difference clears both sides",
    async () => {
      const { lender: a, borrower: b } = await friendsPair();
      const fromA = await lend({ lender: a, borrower: b }, [PRICED_MODEL], { models: [PRICED_MODEL] });
      const fromB = await lend({ lender: b, borrower: a }, [PRICED_MODEL], { models: [PRICED_MODEL] });
      const aOwes = await borrowPriced(a, fromB.share.id, SMALL_USAGE);
      const bOwes = await borrowPriced(b, fromA.share.id, MIXED_USAGE);
      expect([aOwes, bOwes]).toEqual([380_000n, 1_900_000n]);
      const net = bOwes - aOwes;

      expect(moneyView(await balances(a))).toEqual({ total: net, you_owe: 0n, you_are_owed: net, entries: [`user:${b.id}=${net}`] });
      expect(moneyView(await balances(b))).toEqual({ total: -net, you_owe: net, you_are_owed: 0n, entries: [`user:${a.id}=${-net}`] });

      const ledger = must(await call("GET", `/expenses?counterparty_id=${b.id}&limit=100`, { session: a.session }), 200, "list expenses").items;
      const rows = ledger.map((e: Json) => [e.kind, e.debtor.id, e.creditor.id, nano(e.amount)]);
      expect(rows).toHaveLength(2);
      expect(rows).toEqual(
        expect.arrayContaining([
          ["usage", a.id, b.id, aOwes],
          ["usage", b.id, a.id, bOwes],
        ]),
      );

      await settle(b, a, { amount: usd(net) });
      expect(netWith(await balances(a), b.id)).toBe(0n);
      expect(netWith(await balances(b), a.id)).toBe(0n);
    },
    TEST_TIMEOUT_MS,
  );

  async function directAndGroupDebt() {
    const { lender: owner, borrower: member } = await friendsPair();
    const [g1, g2] = await Promise.all(
      [1, 2].map(async (i) => {
        const group = must(await call("POST", "/groups", { session: owner.session, body: { name: `e2e g${i}` } }), 201, "create group");
        must(await call("POST", `/groups/${group.id}/members`, { session: owner.session, body: { user_id: member.id } }), 201, "add member");
        return group.id as string;
      }),
    );
    const { provider } = await createMockProvider(owner, [PRICED_MODEL]);
    const direct = await createShare(owner, provider.id, member, { models: [PRICED_MODEL] });
    const viaG1 = await createShare(owner, provider.id, { groupId: g1 }, { models: [PRICED_MODEL] });
    const directCost = await borrowPriced(member, direct.id, SMALL_USAGE);
    const groupCost = await borrowPriced(member, viaG1.id, MIXED_USAGE);
    expect([directCost, groupCost]).toEqual([380_000n, 1_900_000n]);
    return { owner, member, g1, g2, direct, viaG1, directCost, groupCost };
  }

  function debtorView(debt: bigint, entries: string[]) {
    return { total: -debt, you_owe: debt, you_are_owed: 0n, entries: entries.sort() };
  }

  function creditorView(credit: bigint, entries: string[]) {
    return { total: credit, you_owe: 0n, you_are_owed: credit, entries: entries.sort() };
  }

  test(
    "usage on a group share is owed within that group only, apart from the pair's direct and other-group balances",
    async () => {
      const { owner, member, g1, g2, direct, viaG1, directCost, groupCost } = await directAndGroupDebt();
      const debt = directCost + groupCost;
      expect(moneyView(await balances(member))).toEqual(debtorView(debt, [`user:${owner.id}=${-directCost}`, `group:${g1}=${-groupCost}`]));
      expect(moneyView(await balances(owner))).toEqual(creditorView(debt, [`user:${member.id}=${directCost}`, `group:${g1}=${groupCost}`]));

      const expenses = async (query: string) =>
        must(await call("GET", `/expenses?${query}&limit=100`, { session: member.session }), 200, "list expenses")
          .items.map((e: Json) => [e.kind, e.group_id, e.debtor.id, e.creditor.id, nano(e.amount)]);
      const groupRow = ["usage", g1, member.id, owner.id, groupCost];
      expect(await expenses(`group_id=${g1}`)).toEqual([groupRow]);
      expect(await expenses(`group_id=${g2}`)).toEqual([]);
      expect(await expenses(`counterparty_id=${owner.id}&group_id=${g1}`)).toEqual([groupRow]);
      const withOwner = await expenses(`counterparty_id=${owner.id}`);
      expect(withOwner).toHaveLength(2);
      expect(withOwner).toEqual(expect.arrayContaining([groupRow, ["usage", undefined, member.id, owner.id, directCost]]));

      const events = await usageEvents(member);
      expect(events.find((e) => e.share_id === viaG1.id).group_id).toBe(g1);
      expect(events.find((e) => e.share_id === direct.id).group_id).toBeUndefined();
    },
    TEST_TIMEOUT_MS,
  );

  test(
    "a friend's net is the pair's direct balance only, without their group debts",
    async () => {
      const { owner, member, directCost } = await directAndGroupDebt();
      const netWithFriend = async (user: User, friendId: string) => {
        const friends = must(await call("GET", "/friends?limit=100", { session: user.session }), 200, "list friends").items;
        return nano(friends.find((f: Json) => f.user.id === friendId).net);
      };
      expect([await netWithFriend(owner, member.id), await netWithFriend(member, owner.id)]).toEqual([directCost, -directCost]);
    },
    TEST_TIMEOUT_MS,
  );

  test(
    "the totals count every entry by its own sign, so a group debt and a direct credit do not cancel",
    async () => {
      const { owner, member, g1, directCost, groupCost } = await directAndGroupDebt();
      const { share } = await lend({ lender: member, borrower: owner }, [PRICED_MODEL], { models: [PRICED_MODEL] });
      const credit = (await borrowPriced(owner, share.id, MIXED_USAGE)) - directCost;
      expect(credit).toBe(1_520_000n);

      expect(moneyView(await balances(member))).toEqual({
        total: credit - groupCost,
        you_owe: groupCost,
        you_are_owed: credit,
        entries: [`group:${g1}=${-groupCost}`, `user:${owner.id}=${credit}`].sort(),
      });
      expect(moneyView(await balances(owner))).toEqual({
        total: groupCost - credit,
        you_owe: credit,
        you_are_owed: groupCost,
        entries: [`group:${g1}=${groupCost}`, `user:${member.id}=${-credit}`].sort(),
      });
    },
    TEST_TIMEOUT_MS,
  );

  test(
    "group usage is owed only by the member who used it, not split among the group's members",
    async () => {
      const { lender: owner, borrower: member } = await friendsPair();
      const bystander = await newUser();
      await befriend(bystander, owner);
      const group = must(await call("POST", "/groups", { session: owner.session, body: { name: "e2e g3" } }), 201, "create group");
      for (const user of [member, bystander]) {
        must(await call("POST", `/groups/${group.id}/members`, { session: owner.session, body: { user_id: user.id } }), 201, "add member");
      }
      const { provider } = await createMockProvider(owner, [PRICED_MODEL]);
      const share = await createShare(owner, provider.id, { groupId: group.id }, { models: [PRICED_MODEL] });
      const cost = await borrowPriced(member, share.id, MIXED_USAGE);

      expect(moneyView(await balances(member))).toEqual(debtorView(cost, [`group:${group.id}=${-cost}`]));
      expect(moneyView(await balances(owner))).toEqual(creditorView(cost, [`group:${group.id}=${cost}`]));
      expect(moneyView(await balances(bystander))).toEqual(NO_BALANCE);
    },
    TEST_TIMEOUT_MS,
  );

  test(
    "a settlement in a group moves only that group's balance, and one without a group only the direct balance",
    async () => {
      const { owner, member, g1, directCost, groupCost } = await directAndGroupDebt();
      await settle(member, owner, { group_id: g1, amount: usd(groupCost) });
      expect(moneyView(await balances(member))).toEqual(debtorView(directCost, [`user:${owner.id}=${-directCost}`]));
      expect(moneyView(await balances(owner))).toEqual(creditorView(directCost, [`user:${member.id}=${directCost}`]));

      await settle(member, owner, { amount: usd(directCost) });
      expect(moneyView(await balances(member))).toEqual(NO_BALANCE);
      expect(moneyView(await balances(owner))).toEqual(NO_BALANCE);
    },
    TEST_TIMEOUT_MS,
  );

  test(
    "a former friend can still settle the direct balance left after an unfriend",
    async () => {
      const { lender, borrower } = await friendsPair();
      const { share } = await lend({ lender, borrower }, [PRICED_MODEL], { models: [PRICED_MODEL] });
      const cost = await borrowPriced(borrower, share.id, SMALL_USAGE);
      must(await call("DELETE", `/friends/${lender.id}`, { session: borrower.session }), 204, "unfriend");

      await settle(borrower, lender, { amount: usd(cost) });
      expect(moneyView(await balances(borrower))).toEqual(NO_BALANCE);
      expect(moneyView(await balances(lender))).toEqual(NO_BALANCE);
    },
    TEST_TIMEOUT_MS,
  );

  test.each([
    ["removed by the owner", "owner"],
    ["who left", "member"],
  ] as const)(
    "a member %s can still settle their remaining balance in that group",
    async (_name, actor) => {
      const debt = await directAndGroupDebt();
      const { owner, member, g1, directCost, groupCost } = debt;
      must(await call("DELETE", `/groups/${g1}/members/${member.id}`, { session: debt[actor].session }), 204, "remove the member");

      await settle(member, owner, { group_id: g1, amount: usd(groupCost) });
      expect(moneyView(await balances(member))).toEqual(debtorView(directCost, [`user:${owner.id}=${-directCost}`]));
      expect(moneyView(await balances(owner))).toEqual(creditorView(directCost, [`user:${member.id}=${directCost}`]));
    },
    TEST_TIMEOUT_MS,
  );

  test(
    'a group-mate who is not a friend is paid only with the group_id: without it the payment is 404 not_found ("a payee you may not pay in the given scope is 404 `not_found`") and nothing is created',
    async () => {
      const [host, owner, member] = [await newUser(), await newUser(), await newUser()];
      await befriend(host, owner);
      await befriend(host, member);
      const group = must(await call("POST", "/groups", { session: host.session, body: { name: "e2e scope" } }), 201, "create group");
      for (const user of [owner, member]) {
        must(await call("POST", `/groups/${group.id}/members`, { session: host.session, body: { user_id: user.id } }), 201, "add member");
      }
      const { provider } = await createMockProvider(owner, [PRICED_MODEL]);
      const share = await createShare(owner, provider.id, { groupId: group.id }, { models: [PRICED_MODEL] });
      const cost = await borrowPriced(member, share.id, SMALL_USAGE);
      const settlementIds = async () => Promise.all([member, owner].map(async (u) => (await listed(u, "/settlements")).map((s) => s.id).sort()));
      const before = await settlementIds();

      const unscoped = await call("POST", "/settlements", {
        session: member.session,
        headers: { "idempotency-key": crypto.randomUUID() },
        body: { to_user_id: owner.id, amount: usd(cost) },
      });
      expectRejected(unscoped, 404, "not_found");
      expect(await settlementIds()).toEqual(before);

      await settle(member, owner, { group_id: group.id, amount: usd(cost) });
      expect(moneyView(await balances(member))).toEqual(NO_BALANCE);
    },
    TEST_TIMEOUT_MS,
  );

  type Payment = { payer: User; payee: User; group_id?: string };
  test.each<[string, () => Promise<Payment>]>([
    ["a stranger", async () => ({ payer: await newUser(), payee: await newUser() })],
    [
      "a former friend with no balance left",
      async () => {
        const { borrower: payer, lender: payee } = await friendsPair();
        must(await call("DELETE", `/friends/${payee.id}`, { session: payer.session }), 204, "unfriend");
        return { payer, payee };
      },
    ],
    [
      "a friend and group-mate, under the group_id of another group they are not in",
      async () => {
        const { borrower: payer, lender: payee } = await friendsPair();
        const group = async (name: string) => must(await call("POST", "/groups", { session: payer.session, body: { name } }), 201, "create group").id;
        const shared = await group("e2e shared");
        must(await call("POST", `/groups/${shared}/members`, { session: payer.session, body: { user_id: payee.id } }), 201, "add member");
        return { payer, payee, group_id: await group("e2e without payee") };
      },
    ],
  ])(
    "paying %s is 404 not_found, records no settlement or expense for either side and notifies no one",
    async (_name, setup) => {
      const { payer, payee, ...scope } = await setup();
      const records = () => Promise.all([payer, payee].flatMap((u) => [listed(u, "/settlements"), listed(u, "/expenses")]));
      const before = await records();

      const res = await call("POST", "/settlements", {
        session: payer.session,
        headers: { "idempotency-key": crypto.randomUUID() },
        body: { to_user_id: payee.id, amount: usd(1_000_000_000n), ...scope },
      });
      expectRejected(res, 404, "not_found");
      await Bun.sleep(QUIET_MS);
      expect(await records()).toEqual(before);
      expect((await listed(payee, "/notifications")).filter((n) => n.kind === "settlement_proposed")).toEqual([]);
    },
    TEST_TIMEOUT_MS,
  );

  test(
    "the proposer cannot confirm its own settlement",
    async () => {
      const { borrower, lender } = await pair();
      const note = `e2e-self-${randomHex()}`;
      const proposed = must(
        await call("POST", "/settlements", {
          session: borrower.session,
          headers: { "idempotency-key": `e2e-idem-${note}` },
          body: { to_user_id: lender.id, amount: usd(1n), note },
        }),
        201,
        "propose settlement",
      );
      const selfConfirm = await call("POST", `/settlements/${proposed.id}/confirm`, { session: borrower.session });
      expect(selfConfirm.status).toBe(403);
      const listed = must(await call("GET", "/settlements?limit=100", { session: borrower.session }), 200, "list settlements").items;
      expect(listed.find((s: Json) => s.id === proposed.id)?.status).toBe("pending");
    },
    TEST_TIMEOUT_MS,
  );

  test(
    "usage lists a slow request that ended last before a fast one that started after it and ended first",
    async () => {
      const p = await friendsPair();
      const mock = await mockUpstream();
      const lent = await lend(p, [SLOW_MODEL, FAST_MODEL], { models: [SLOW_MODEL, FAST_MODEL] });
      mock.setScenario(SLOW_MODEL, { headerDelayMs: 1_500 });
      const slow = chat(p.borrower.key, `${lent.share.id}/${SLOW_MODEL}`);
      await poll("the slow request to reach the upstream", async () => upstreamCalls(mock, lent.credential).length, (n) => n === 1);
      must(await chat(p.borrower.key, `${lent.share.id}/${FAST_MODEL}`), 200, "fast chat");
      must(await slow, 200, "slow chat");

      const models = await poll("both usage events", async () => (await usageEvents(p.borrower)).map((e) => e.model), (m) => m.length === 2);
      expect(models).toEqual([SLOW_MODEL, FAST_MODEL]);
    },
    TEST_TIMEOUT_MS,
  );

  test(
    "expenses list the most recently recorded entry first",
    async () => {
      const p = await friendsPair();
      (await mockUpstream()).setScenario(PRICED_MODEL, {});
      const lent = await lend(p, [PRICED_MODEL], { models: [PRICED_MODEL] });
      const expenseEvents = async () => (await listed(p.borrower, "/expenses")).map((e) => e.usage_event_id);
      const events: string[] = [];
      for (const n of [1, 2]) {
        const seen = await usageIds(p.borrower);
        must(await chat(p.borrower.key, `${lent.share.id}/${PRICED_MODEL}`), 200, `chat ${n}`);
        events.push((await resolvedUsageEvent(p.borrower, seen, PRICED_MODEL)).id);
        await poll(`expense ${n}`, expenseEvents, (ids) => ids.length === n);
      }
      expect(await expenseEvents()).toEqual([events[1], events[0]]);
    },
    TEST_TIMEOUT_MS,
  );

  test(
    "own-provider usage is addressed as <provider_id>/<model>, tracked as own_resource and creates no debt",
    async () => {
      const { lender: owner } = await pair();
      const mock = await mockUpstream();
      const { provider } = await createMockProvider(owner, [PRICED_MODEL]);
      const id = `${provider.id}/${PRICED_MODEL}`;
      const models = must(await call("GET", "/v1/models", { key: owner.key }), 200, "owner /v1/models");
      expect(models.data.map((m: Json) => m.id)).toContain(id);

      const before = await balances(owner);
      const seen = await usageIds(owner);
      mock.setScenario(PRICED_MODEL, { usage: { prompt_tokens: 100, completion_tokens: 10 } });
      must(await chat(owner.key, id), 200, `chat via own ${id}`);

      const ev = await newUsageEvent(owner, seen);
      expect(ev.own_resource).toBe(true);
      expect(ev.share_id).toBeUndefined();
      expect(ev.provider_id).toBe(provider.id);
      expect(ev.borrower.id).toBe(owner.id);
      expect(ev.lender.id).toBe(owner.id);
      expect(moneyView(await balances(owner))).toEqual(moneyView(before));
    },
    TEST_TIMEOUT_MS,
  );

  test(
    "a borrowed request that cannot be valued is in the lender's unresolved_count and never counted as zero for them",
    async () => {
      const { lender } = await pair();
      const before = await balances(lender);
      const { borrower, seen } = await borrowOnce(UNPRICED_MODEL, MIXED_USAGE);
      const ev = await newUsageEvent(borrower, seen);
      expect(ev.resolution).toBe("unresolved_pricing");
      await expectNotCountedAsZero(lender, ev, before);
    },
    TEST_TIMEOUT_MS,
  );

  test(
    "own-provider usage that cannot be valued is not in the owner's unresolved_count",
    async () => {
      const owner = await newUser();
      const { provider } = await createMockProvider(owner, [UNPRICED_MODEL]);
      const before = await balances(owner);
      const seen = await usageIds(owner);
      must(await chat(owner.key, `${provider.id}/${UNPRICED_MODEL}`), 200, "chat via own provider");

      const ev = await newUsageEvent(owner, seen);
      expect(ev).toMatchObject({ own_resource: true, resolution: "unresolved_pricing" });
      await Bun.sleep(QUIET_MS);
      expect((await balances(owner)).unresolved_count).toBe(before.unresolved_count);
    },
    TEST_TIMEOUT_MS,
  );

  test(
    "a response without usage is unresolved_usage and never counted as zero",
    async () => {
      const { borrower } = await pair();
      const before = await balances(borrower);
      const { seen } = await borrowOnce(PRICED_MODEL, null);
      const ev = await newUsageEvent(borrower, seen);
      expect(ev.resolution).toBe("unresolved_usage");
      expect(ev.tokens).toBeUndefined();
      expect(ev.cost).toBeUndefined();
      await expectNotCountedAsZero(borrower, ev, before);
    },
    TEST_TIMEOUT_MS,
  );

  test(
    "usage on a model without a rate card is unresolved_pricing with tokens kept and never counted as zero",
    async () => {
      const { borrower } = await pair();
      const before = await balances(borrower);
      const { seen } = await borrowOnce(UNPRICED_MODEL, MIXED_USAGE);
      const ev = await newUsageEvent(borrower, seen);
      expect(ev.resolution).toBe("unresolved_pricing");
      expect(ev.tokens).toMatchObject(MIXED_TOKENS);
      expect(ev.cost).toBeUndefined();
      await expectNotCountedAsZero(borrower, ev, before);
    },
    TEST_TIMEOUT_MS,
  );

  test(
    "/usage role=borrower lists what you borrowed and role=lender what you lent, your own-provider use in both; role=any and no role list all",
    async () => {
      const [me, lender, borrower] = [await newUser(), await newUser(), await newUser()];
      await befriend(me, lender);
      await befriend(borrower, me);
      const borrowed = await lend({ lender, borrower: me }, [FILTER_MODEL], { models: [FILTER_MODEL] });
      const lentOut = await lend({ lender: me, borrower }, [FILTER_MODEL], { models: [FILTER_MODEL] });
      const { provider: own } = await createMockProvider(me, [FILTER_MODEL]);
      must(await chat(me.key, `${borrowed.share.id}/${FILTER_MODEL}`), 200, "borrow");
      must(await chat(borrower.key, `${lentOut.share.id}/${FILTER_MODEL}`), 200, "lend");
      must(await chat(me.key, `${own.id}/${FILTER_MODEL}`), 200, "own-provider use");
      const label = (e: Json) => ({ [borrowed.share.id]: "borrowed", [lentOut.share.id]: "lent" })[e.share_id] ?? (e.own_resource ? "own" : e.id);
      const labels = async (query: string) => (await listed(me, `/usage${query}`)).map(label).sort();
      await poll("three usage events", () => labels(""), (l) => l.length === 3);
      expect({
        borrower: await labels("?role=borrower"),
        lender: await labels("?role=lender"),
        any: await labels("?role=any"),
        none: await labels(""),
      }).toEqual({
        borrower: ["borrowed", "own"],
        lender: ["lent", "own"],
        any: ["borrowed", "lent", "own"],
        none: ["borrowed", "lent", "own"],
      });
    },
    TEST_TIMEOUT_MS,
  );

  test(
    "/usage since includes an event at exactly its occurred_at and until excludes it; until just after it includes it",
    async () => {
      const p = await friendsPair();
      const { share } = await lend(p, [FILTER_MODEL], { models: [FILTER_MODEL] });
      const events: Json[] = [];
      for (const n of [1, 2, 3]) {
        const seen = await usageIds(p.borrower);
        must(await chat(p.borrower.key, `${share.id}/${FILTER_MODEL}`), 200, `request ${n}`);
        events.push(await newUsageEvent(p.borrower, seen));
      }
      const at = (e: Json) => encodeURIComponent(e.occurred_at);
      // Date reads occurred_at to whole milliseconds, so one more is after it whatever precision it carries.
      const justAfter = (e: Json) => encodeURIComponent(new Date(Date.parse(e.occurred_at) + 1).toISOString());
      const listedIndexes = async (query: string) => (await listed(p.borrower, `/usage?${query}`)).map((e) => events.findIndex((ev) => ev.id === e.id)).sort();
      expect({
        sinceAt: await listedIndexes(`since=${at(events[1])}`),
        untilAt: await listedIndexes(`until=${at(events[1])}`),
        untilJustAfter: await listedIndexes(`until=${justAfter(events[1])}`),
        sinceAtUntilAt: await listedIndexes(`since=${at(events[1])}&until=${at(events[2])}`),
      }).toEqual({ sinceAt: [1, 2], untilAt: [0], untilJustAfter: [0, 1], sinceAtUntilAt: [1] });
    },
    TEST_TIMEOUT_MS,
  );

  test.each([
    ["equal to", 0],
    ["before", -1],
  ] as const)(
    "/usage with until %s since is 400 validation_failed",
    async (_, untilOffsetMs) => {
      const user = await newUser();
      const since = Date.parse("2026-01-01T00:00:00Z");
      const query = `since=${new Date(since).toISOString()}&until=${new Date(since + untilOffsetMs).toISOString()}`;
      expectRejected(await call("GET", `/usage?${query}`, { session: user.session }), 400, "validation_failed");
    },
    TEST_TIMEOUT_MS,
  );
});
