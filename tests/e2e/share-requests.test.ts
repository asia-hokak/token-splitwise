import { describe, expect, test } from "bun:test";
import {
  BASE,
  PRICED_MODEL,
  QUIET_MS,
  TEST_TIMEOUT_MS,
  befriend,
  borrowRows,
  call,
  chat,
  createMockProvider,
  createShare,
  displayName,
  expectRejected,
  friendsPair,
  listed,
  mockUpstream,
  must,
  nano,
  newUser,
  poll,
  randomHex,
  upstreamCalls,
  usd,
  type HttpResult,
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
const UNLISTED_MODEL = "e2e-ask-unlisted";

type Asked = { p: Pair; lent: Lent; request: Json; groupName?: string };

async function ask(forGroup = false): Promise<Asked> {
  const p = await friendsPair();
  const group = forGroup ? await groupOf(p) : undefined;
  const visibility = group ? { visibility: "groups", visible_group_ids: [group.id] } : {};
  const lent = await createMockProvider(p.lender, [ASKED_MODEL, COUNTER_MODEL], visibility);
  return { p, lent, request: await requestAccess(p, lent.provider.id, group?.id), groupName: group?.name };
}

function sendRequest({ borrower }: Pair, providerId: string, groupId?: string, terms: Json = ASKED) {
  return call("POST", "/share-requests", {
    session: borrower.session,
    headers: { "idempotency-key": crypto.randomUUID() },
    body: { provider_id: providerId, group_id: groupId, terms },
  });
}

async function requestAccess(p: Pair, providerId: string, groupId?: string): Promise<Json> {
  return must(await sendRequest(p, providerId, groupId), 201, "ask for access");
}

async function groupOf({ lender, borrower }: Pair): Promise<Json> {
  const name = `e2e ask ${randomHex(3)}`;
  const group = must(await call("POST", "/groups", { session: lender.session, body: { name } }), 201, "create group");
  const member = { session: lender.session, body: { user_id: borrower.id } };
  must(await call("POST", `/groups/${group.id}/members`, member), 201, "add member");
  return group;
}

async function askAndCounter(): Promise<Asked> {
  const asked = await ask();
  const countered = must(await decide(asked.p.lender, asked.request.id, "counter", COUNTERED), 200, "counter");
  expect(countered.status).toBe("countered");
  await expectTold(asked, [], [counterNotice(asked)]);
  return asked;
}

function decide(user: User, requestId: string, action: "accept" | "decline" | "counter", body?: unknown) {
  return call("POST", `/share-requests/${requestId}/${action}`, { session: user.session, body });
}

function notice(asked: Asked, actor: "owner" | "requester", did: string): string {
  const group = asked.groupName ? ` The request is for the group "${asked.groupName}".` : "";
  return `${asked.request[actor].display_name} ${did} for ${asked.lent.provider.display_name}.${group}`;
}

async function askedNotice({ p, lent, groupName }: Asked): Promise<string> {
  const asked = `${await displayName(p.borrower)} asked to use ${lent.provider.display_name}`;
  return groupName ? `${asked} for the group "${groupName}". Accepting shares it with every member of that group.` : `${asked}.`;
}

function counterNotice(asked: Asked): string {
  return notice(asked, "owner", "proposed different terms for your request");
}

async function decidedBodies(user: User, requestId: string): Promise<string[]> {
  const items = must(await call("GET", "/notifications?limit=100", { session: user.session }), 200, "list notifications").items;
  return items.filter((n: Json) => n.kind === "share_request_decided" && n.subject?.id === requestId).map((n: Json) => n.body);
}

async function expectTold({ p, request }: Asked, owner: string[], requester: string[]): Promise<void> {
  expect(await decidedBodies(p.lender, request.id)).toEqual(owner);
  expect(await decidedBodies(p.borrower, request.id)).toEqual(requester);
}

async function statusOf({ p, request }: Asked): Promise<string> {
  const res = await call("GET", "/share-requests?direction=outgoing&limit=100", { session: p.borrower.session });
  return must(res, 200, "list outgoing requests").items.find((r: Json) => r.id === request.id)?.status;
}

async function sharesOn({ p, lent }: Pick<Asked, "p" | "lent">): Promise<Json[]> {
  const items = must(await call("GET", "/shares?limit=100", { session: p.lender.session }), 200, "list shares").items;
  return items.filter((s: Json) => s.provider.id === lent.provider.id);
}

async function modelIds(user: User): Promise<string[]> {
  return must(await call("GET", "/v1/models", { key: user.key }), 200, "list models").data.map((m: Json) => m.id);
}

async function pendingIds(user: User, providerId: string, groupId?: string): Promise<(string | undefined)[]> {
  const rows = await listed(user, groupId ? `/borrow?group_id=${groupId}` : "/borrow");
  return rows.filter((b) => b.provider.id === providerId).map((b) => b.pending_request_id);
}

async function requestNotices(user: User): Promise<Json[]> {
  return (await listed(user, "/notifications")).filter((n) => n.kind === "share_request");
}

async function getShare(user: User, id: string): Promise<Json> {
  return must(await call("GET", `/shares/${id}`, { session: user.session }), 200, "get share");
}

async function expectNoAccess(asked: Asked): Promise<void> {
  const { p, lent } = asked;
  const mock = await mockUpstream();
  expect(await sharesOn(asked)).toEqual([]);
  expect(await modelIds(p.borrower)).toEqual([]);
  for (const model of [ASKED_MODEL, COUNTER_MODEL]) {
    expectRejected(await chat(p.borrower.key, `${lent.provider.id}/${model}`), 404, "not_found");
  }
  expect(upstreamCalls(mock, lent.credential)).toEqual([]);
}

type SendModels = (models: string[]) => Promise<HttpResult>;

const UNLISTED_SENDERS: [string, (p: Pair, lent: Lent) => Promise<SendModels>][] = [
  [
    "createShare",
    async (p, lent) => (models) =>
      call("POST", "/shares", {
        session: p.lender.session,
        headers: { "idempotency-key": crypto.randomUUID() },
        body: { provider_id: lent.provider.id, grantee: { type: "user", id: p.borrower.id }, approval_mode: "auto", ends_at: ENDS_AT, models },
      }),
  ],
  [
    "updateShare",
    async (p, lent) => {
      const share = await createShare(p.lender, lent.provider.id, p.borrower, { models: [ASKED_MODEL] });
      return (models) => call("PATCH", `/shares/${share.id}`, { session: p.lender.session, body: { models } });
    },
  ],
  ["createShareRequest", async (p, lent) => (models) => sendRequest(p, lent.provider.id, undefined, { ...ASKED, models })],
  [
    "counterShareRequest",
    async (p, lent) => {
      const request = await requestAccess(p, lent.provider.id);
      return (models) => decide(p.lender, request.id, "counter", { ...COUNTERED, models });
    },
  ],
];

async function sharingState(p: Pair, lent: Lent): Promise<Json> {
  const requests = (await listed(p.borrower, "/share-requests?direction=outgoing")).filter((r) => r.provider_id === lent.provider.id);
  return { shares: await sharesOn({ p, lent }), requests };
}

describe.skipIf(!BASE)("share requests", () => {
  test.each(UNLISTED_SENDERS.flatMap(([op, ready]) => [[UNLISTED_MODEL], [ASKED_MODEL, UNLISTED_MODEL]].map((models) => [op, models, ready] as const)))(
    "%s with models %j, one the provider does not list, is 400 validation_failed and changes nothing",
    async (_, models, ready) => {
      const p = await friendsPair();
      const lent = await createMockProvider(p.lender, [ASKED_MODEL, COUNTER_MODEL]);
      const send = await ready(p, lent);
      const before = await sharingState(p, lent);
      expectRejected(await send(models), 400, "validation_failed");
      expect(await sharingState(p, lent)).toEqual(before);
    },
    TEST_TIMEOUT_MS,
  );

  test.each([
    ["the owner accepts it", false, "lender", "accept"],
    ["the owner declines it", false, "lender", "decline"],
    ["the requester accepts the counter", true, "borrower", "accept"],
    ["the requester declines the counter", true, "borrower", "decline"],
  ] as const)(
    "/borrow's pending_request_id is absent with no request, names the request while pending or countered, and is gone once %s",
    async (_, counter, decider, action) => {
      const p = await friendsPair();
      const lent = await createMockProvider(p.lender, [ASKED_MODEL, COUNTER_MODEL]);
      expect(await pendingIds(p.borrower, lent.provider.id)).toEqual([undefined]);
      const request = await requestAccess(p, lent.provider.id);
      expect(await pendingIds(p.borrower, lent.provider.id)).toEqual([request.id]);
      if (counter) {
        must(await decide(p.lender, request.id, "counter", COUNTERED), 200, "counter");
        expect(await pendingIds(p.borrower, lent.provider.id)).toEqual([request.id]);
      }
      must(await decide(p[decider], request.id, action), 200, action);
      expect(await pendingIds(p.borrower, lent.provider.id)).toEqual([undefined]);
    },
    TEST_TIMEOUT_MS,
  );

  test(
    "with a request for yourself and a newer one for group G, /borrow names yours and /borrow?group_id=G names the group's",
    async () => {
      const p = await friendsPair();
      const group = await groupOf(p);
      const lent = await createMockProvider(p.lender, [ASKED_MODEL], { visibility: "groups", visible_group_ids: [group.id] });
      const mine = await requestAccess(p, lent.provider.id);
      const forGroup = await requestAccess(p, lent.provider.id, group.id);
      expect(await pendingIds(p.borrower, lent.provider.id)).toEqual([mine.id]);
      expect(await pendingIds(p.borrower, lent.provider.id, group.id)).toEqual([forGroup.id]);
    },
    TEST_TIMEOUT_MS,
  );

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

      const share = await getShare(p.borrower, accepted.share_id);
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
      await expectTold(asked, [notice(asked, "requester", "accepted your counter-proposal")], [counterNotice(asked)]);
    },
    TEST_TIMEOUT_MS,
  );

  test(
    "a group request for a provider the group does not make visible is 404 not_found, even when friendship does",
    async () => {
      const p = await friendsPair();
      const lent = await createMockProvider(p.lender, [ASKED_MODEL]);
      const group = await groupOf(p);
      expectRejected(await sendRequest(p, lent.provider.id, group.id), 404, "not_found");
    },
    TEST_TIMEOUT_MS,
  );

  test(
    "accepting a group's request grants the share to the whole group: a member who did not ask can use it, a non-member cannot",
    async () => {
      const { p, lent, request, groupName } = await ask(true);
      expect(request.group).toEqual({ id: expect.any(String), name: groupName });
      const [member, outsider] = [await newUser(), await newUser()];
      for (const user of [member, outsider]) await befriend(user, p.lender);
      must(await call("POST", `/groups/${request.group.id}/members`, { session: p.lender.session, body: { user_id: member.id } }), 201, "add a member who did not ask");
      const mock = await mockUpstream();

      const accepted = must(await decide(p.lender, request.id, "accept"), 200, "accept");
      expect((await getShare(p.lender, accepted.share_id)).grantee).toMatchObject({ type: "group", id: request.group.id });
      expect(await modelIds(member)).toEqual([`${accepted.share_id}/${ASKED_MODEL}`]);
      must(await chat(member.key, `${accepted.share_id}/${ASKED_MODEL}`), 200, "the member's chat on the group share");
      expect(upstreamCalls(mock, lent.credential)).toHaveLength(1);

      expect(await modelIds(outsider)).toEqual([]);
      expectRejected(await chat(outsider.key, `${accepted.share_id}/${ASKED_MODEL}`), 404, "not_found");
      expect(upstreamCalls(mock, lent.credential)).toHaveLength(1);
    },
    TEST_TIMEOUT_MS,
  );

  test.each([
    ["a request", false],
    ["a group's request", true],
  ] as const)(
    "%s tells the owner once who asked for which provider, with the request as subject, and tells the requester nothing",
    async (_, forGroup) => {
      const asked = await ask(forGroup);
      const { p, request } = asked;
      await poll("the owner's share_request notice", () => requestNotices(p.lender), (notices) => notices.length > 0);
      await Bun.sleep(QUIET_MS);
      expect((await requestNotices(p.lender)).map(({ title, body, subject }) => ({ title, body, subject }))).toEqual([
        { title: "Share request", body: await askedNotice(asked), subject: { type: "share_request", id: request.id } },
      ]);
      const toRequester = (await listed(p.borrower, "/notifications")).filter((n) => n.kind === "share_request" || n.subject?.id === request.id);
      expect(toRequester).toEqual([]);
    },
    TEST_TIMEOUT_MS,
  );

  test(
    "an ask share is not usable, listed or proxied until the owner accepts the grantee's request",
    async () => {
      const p = await friendsPair();
      const lent = await createMockProvider(p.lender, [ASKED_MODEL]);
      const share = await createShare(p.lender, lent.provider.id, p.borrower, { models: [ASKED_MODEL] }, "ask");
      const mock = await mockUpstream();

      expect(await borrowRows(p.borrower, lent.provider.id)).toEqual([{ usable: false, shareId: share.id }]);
      expect(await modelIds(p.borrower)).toEqual([]);
      expectRejected(await chat(p.borrower.key, `${share.id}/${ASKED_MODEL}`), 403, "share_requires_approval");
      expect(upstreamCalls(mock, lent.credential)).toEqual([]);

      const askBefore = await getShare(p.borrower, share.id);
      const request = await requestAccess(p, lent.provider.id);
      const acceptFrom = Date.now();
      const accepted = must(await decide(p.lender, request.id, "accept"), 200, "accept");
      const acceptTo = Date.now();
      expect(accepted.share_id).not.toBe(share.id);
      const granted = await getShare(p.borrower, accepted.share_id);
      expect(granted.approval_mode).toBe("auto");
      expect(granted.terms).toEqual({ ...accepted.terms, starts_at: expect.any(String) });
      expect(Date.parse(granted.terms.starts_at)).toBeGreaterThanOrEqual(acceptFrom - 1_000);
      expect(Date.parse(granted.terms.starts_at)).toBeLessThanOrEqual(acceptTo + 1_000);
      expect(await getShare(p.borrower, share.id)).toEqual(askBefore);

      expect(await borrowRows(p.borrower, lent.provider.id)).toEqual([{ usable: true, shareId: accepted.share_id }]);
      expect(await modelIds(p.borrower)).toEqual([`${accepted.share_id}/${ASKED_MODEL}`]);
      expectRejected(await chat(p.borrower.key, `${share.id}/${ASKED_MODEL}`), 403, "share_requires_approval");
      must(await chat(p.borrower.key, `${accepted.share_id}/${ASKED_MODEL}`), 200, "chat once accepted");
      expect(upstreamCalls(mock, lent.credential)).toHaveLength(1);
    },
    TEST_TIMEOUT_MS,
  );

  test.each([
    ["a request", false],
    ["a group's request", true],
  ] as const)(
    "when the owner accepts %s, only the requester is told who accepted and for which provider",
    async (_, forGroup) => {
      const asked = await ask(forGroup);
      expect(must(await decide(asked.p.lender, asked.request.id, "accept"), 200, "accept").status).toBe("accepted");
      await expectTold(asked, [], [notice(asked, "owner", "accepted your request")]);
    },
    TEST_TIMEOUT_MS,
  );

  test.each([
    [
      "the owner declines a pending request",
      ask,
      "lender",
      (a: Asked) => expectTold(a, [], [notice(a, "owner", "declined your request")]),
    ],
    [
      "the requester declines a counter",
      askAndCounter,
      "borrower",
      (a: Asked) => expectTold(a, [notice(a, "requester", "declined your counter-proposal")], [counterNotice(a)]),
    ],
  ] as const)(
    "after %s there is no share or access, only the other party is told, and deciding again is 409",
    async (_, setup, decider, expectToldOfDecline) => {
      const asked = await setup();
      const user = asked.p[decider];
      expect(must(await decide(user, asked.request.id, "decline"), 200, "decline").status).toBe("declined");
      await expectNoAccess(asked);
      expectRejected(await decide(user, asked.request.id, "accept"), 409);
      expectRejected(await decide(user, asked.request.id, "decline"), 409);
      expect(await statusOf(asked)).toBe("declined");
      await expectNoAccess(asked);
      await expectToldOfDecline(asked);
    },
    TEST_TIMEOUT_MS,
  );
});
