import { describe, expect, test } from "bun:test";
import {
  BASE,
  PRICED_MODEL,
  TEST_TIMEOUT_MS,
  call,
  chat,
  createMockProvider,
  expectRejected,
  friendsPair,
  mockUpstream,
  must,
  nano,
  upstreamCalls,
  usd,
  type Json,
  type Lent,
  type Pair,
  type User,
} from "./helpers";

const ASKED_MODEL = "e2e-ask-asked";
const COUNTER_MODEL = PRICED_MODEL;
const ENDS_AT = new Date(Date.now() + 3_600_000).toISOString();
const ASKED = { ends_at: ENDS_AT, models: [ASKED_MODEL], request_limit: 5 };
const COUNTERED = { ends_at: ENDS_AT, models: [COUNTER_MODEL], request_limit: 2, usd_limit: usd(1_000_000_000n) };

type Asked = { p: Pair; lent: Lent; request: Json };

async function ask(): Promise<Asked> {
  const p = await friendsPair();
  const lent = await createMockProvider(p.lender, [ASKED_MODEL, COUNTER_MODEL]);
  const res = await call("POST", "/share-requests", {
    session: p.borrower.session,
    headers: { "idempotency-key": crypto.randomUUID() },
    body: { provider_id: lent.provider.id, terms: ASKED },
  });
  return { p, lent, request: must(res, 201, "ask for access") };
}

async function askAndCounter(): Promise<Asked> {
  const asked = await ask();
  const countered = must(await decide(asked.p.lender, asked.request.id, "counter", COUNTERED), 200, "counter");
  expect(countered.status).toBe("countered");
  return asked;
}

function decide(user: User, requestId: string, action: "accept" | "decline" | "counter", body?: unknown) {
  return call("POST", `/share-requests/${requestId}/${action}`, { session: user.session, body });
}

async function statusOf({ p, request }: Asked): Promise<string> {
  const res = await call("GET", "/share-requests?direction=outgoing&limit=100", { session: p.borrower.session });
  return must(res, 200, "list outgoing requests").items.find((r: Json) => r.id === request.id)?.status;
}

async function sharesOn({ p, lent }: Asked): Promise<Json[]> {
  const items = must(await call("GET", "/shares?limit=100", { session: p.lender.session }), 200, "list shares").items;
  return items.filter((s: Json) => s.provider.id === lent.provider.id);
}

async function modelIds(user: User): Promise<string[]> {
  return must(await call("GET", "/v1/models", { key: user.key }), 200, "list models").data.map((m: Json) => m.id);
}

async function expectNoAccess(asked: Asked): Promise<void> {
  const { p, lent } = asked;
  const mock = await mockUpstream();
  expect(await sharesOn(asked)).toEqual([]);
  expect(await modelIds(p.borrower)).toEqual([]);
  for (const model of [ASKED_MODEL, COUNTER_MODEL]) {
    expectRejected(await chat(p.borrower.key, `${lent.provider.id}/${model}`), 404);
  }
  expect(upstreamCalls(mock, lent.credential)).toEqual([]);
}

describe.skipIf(!BASE)("share requests", () => {
  test(
    "the requester cannot accept their own pending request (409), and a pending request grants no access",
    async () => {
      const asked = await ask();
      await expectNoAccess(asked);
      expectRejected(await decide(asked.p.borrower, asked.request.id, "accept"), 409);
      expect(await statusOf(asked)).toBe("pending");
      await expectNoAccess(asked);
    },
    TEST_TIMEOUT_MS,
  );

  test(
    "the owner cannot accept their own counter (409), and a countered request grants no access",
    async () => {
      const asked = await askAndCounter();
      await expectNoAccess(asked);
      expectRejected(await decide(asked.p.lender, asked.request.id, "accept"), 409);
      expect(await statusOf(asked)).toBe("countered");
      await expectNoAccess(asked);
    },
    TEST_TIMEOUT_MS,
  );

  test(
    "accepting a counter grants the counter terms, not the asked ones, and only once",
    async () => {
      const asked = await askAndCounter();
      const { p, lent } = asked;
      const mock = await mockUpstream();
      const accepted = must(await decide(p.borrower, asked.request.id, "accept"), 200, "accept counter");
      expect(accepted.status).toBe("accepted");

      const share = must(await call("GET", `/shares/${accepted.share_id}`, { session: p.borrower.session }), 200, "get share");
      expect(share.status).toBe("active");
      expect(share.terms.models).toEqual([COUNTER_MODEL]);
      expect(share.terms.request_limit).toBe(COUNTERED.request_limit);
      expect(nano(share.terms.usd_limit)).toBe(1_000_000_000n);
      expect(await modelIds(p.borrower)).toEqual([`${share.id}/${COUNTER_MODEL}`]);

      expectRejected(await chat(p.borrower.key, `${share.id}/${ASKED_MODEL}`), 403, "model_not_allowed");
      expect(upstreamCalls(mock, lent.credential)).toEqual([]);
      must(await chat(p.borrower.key, `${share.id}/${COUNTER_MODEL}`), 200, "chat on the counter model");
      expect(upstreamCalls(mock, lent.credential)).toHaveLength(1);

      expectRejected(await decide(p.borrower, asked.request.id, "accept"), 409);
      expect((await sharesOn(asked)).map((s) => s.id)).toEqual([share.id]);
    },
    TEST_TIMEOUT_MS,
  );

  test.each([
    ["the owner declines a pending request", ask, "lender"],
    ["the requester declines a counter", askAndCounter, "borrower"],
  ] as const)(
    "after %s there is no share or access, and deciding again is 409",
    async (_, setup, decider) => {
      const asked = await setup();
      const user = asked.p[decider];
      expect(must(await decide(user, asked.request.id, "decline"), 200, "decline").status).toBe("declined");
      await expectNoAccess(asked);
      expectRejected(await decide(user, asked.request.id, "accept"), 409);
      expectRejected(await decide(user, asked.request.id, "decline"), 409);
      expect(await statusOf(asked)).toBe("declined");
      await expectNoAccess(asked);
    },
    TEST_TIMEOUT_MS,
  );
});
