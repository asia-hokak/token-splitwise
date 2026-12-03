import { describe, expect, test } from "bun:test";
import {
  BASE,
  PRICED_MODEL,
  TEST_TIMEOUT_MS,
  befriend,
  call,
  chat,
  createMockProvider,
  createShare,
  expectRejected,
  friendsPair,
  lend,
  mockUpstream,
  must,
  newUser,
  poll,
  usd,
  type Json,
  type User,
} from "./helpers";

// Notifications may be written after the proxied response, so an absence is only checked after this wait.
const QUIET_MS = 1_000;

async function limitNotices(user: User): Promise<Json[]> {
  const items = must(await call("GET", "/notifications?limit=100", { session: user.session }), 200, "list notifications").items;
  return items.filter((n: Json) => n.kind.startsWith("share_limit_")).map((n: Json) => ({ kind: n.kind, subject: { type: n.subject?.type, id: n.subject?.id } }));
}

async function noticesOnceSettled(users: User[], count: number): Promise<Json[][]> {
  await poll(
    `${count} limit notifications each`,
    () => Promise.all(users.map(limitNotices)),
    (lists) => lists.every((l) => l.length >= count),
  );
  await Bun.sleep(QUIET_MS);
  return Promise.all(users.map(limitNotices));
}

function notice(kind: "share_limit_near" | "share_limit_reached", shareId: string) {
  return { kind, subject: { type: "share", id: shareId } };
}

describe.skipIf(!BASE)("share limit notifications", () => {
  test(
    "request_limit 11: near once when requests_used crosses 80%, reached once at the limit, nothing for a refused request",
    async () => {
      const p = await friendsPair();
      const model = "e2e-limitnote-count";
      // 80% of 11 is 8.8: no request lands exactly on it, and two fall between it and the limit.
      const lent = await lend(p, [model], { models: [model], request_limit: 11 });
      const send = async (n: number) => must(await chat(p.borrower.key, `${lent.share.id}/${model}`), 200, `request ${n}`);
      const users = [p.lender, p.borrower];
      const near = notice("share_limit_near", lent.share.id);
      const reached = notice("share_limit_reached", lent.share.id);

      for (let n = 1; n <= 8; n++) await send(n);
      await Bun.sleep(QUIET_MS);
      expect(await Promise.all(users.map(limitNotices))).toEqual([[], []]);

      await send(9);
      expect(await noticesOnceSettled(users, 1)).toEqual([[near], [near]]);

      await send(10);
      await Bun.sleep(QUIET_MS);
      expect(await Promise.all(users.map(limitNotices))).toEqual([[near], [near]]);

      await send(11);
      expect(await noticesOnceSettled(users, 2)).toEqual([
        [reached, near],
        [reached, near],
      ]);

      expectRejected(await chat(p.borrower.key, `${lent.share.id}/${model}`), 402, "limit_exhausted");
      await Bun.sleep(QUIET_MS);
      expect(await Promise.all(users.map(limitNotices))).toEqual([
        [reached, near],
        [reached, near],
      ]);
    },
    TEST_TIMEOUT_MS,
  );

  test(
    "request_limit 1: the first request crosses 80% and the limit at once, so only reached is sent",
    async () => {
      const p = await friendsPair();
      const model = "e2e-limitnote-both";
      const lent = await lend(p, [model], { models: [model], request_limit: 1 });
      must(await chat(p.borrower.key, `${lent.share.id}/${model}`), 200, "request 1");
      const reached = notice("share_limit_reached", lent.share.id);
      expect(await noticesOnceSettled([p.lender, p.borrower], 1)).toEqual([[reached], [reached]]);
    },
    TEST_TIMEOUT_MS,
  );

  test(
    "usd_limit: a settle that crosses 80% sends near once, and one that reaches the limit sends reached",
    async () => {
      const p = await friendsPair();
      const mock = await mockUpstream();
      const lent = await lend(p, [PRICED_MODEL], { models: [PRICED_MODEL], max_output_tokens: 5, usd_limit: usd(1_000_000_000n) });
      const users = [p.lender, p.borrower];
      const near = notice("share_limit_near", lent.share.id);
      const reached = notice("share_limit_reached", lent.share.id);
      try {
        // The rate card prices an input token at 1000 nano-USD: 0.85 USD, then 0.2 USD more.
        mock.setScenario(PRICED_MODEL, { usage: { prompt_tokens: 850_000, completion_tokens: 0 } });
        must(await chat(p.borrower.key, `${lent.share.id}/${PRICED_MODEL}`), 200, "request to 85%");
        expect(await noticesOnceSettled(users, 1)).toEqual([[near], [near]]);

        mock.setScenario(PRICED_MODEL, { usage: { prompt_tokens: 200_000, completion_tokens: 0 } });
        must(await chat(p.borrower.key, `${lent.share.id}/${PRICED_MODEL}`), 200, "request past the limit");
        expect(await noticesOnceSettled(users, 2)).toEqual([
          [reached, near],
          [reached, near],
        ]);
      } finally {
        mock.setScenario(PRICED_MODEL, {});
      }
    },
    TEST_TIMEOUT_MS,
  );

  test(
    "a group share notifies the lender and every member, and no one outside the group",
    async () => {
      const [lender, member, other, outsider] = [await newUser(), await newUser(), await newUser(), await newUser()];
      await Promise.all([member, other, outsider].map((u) => befriend(u, lender)));
      const group = must(await call("POST", "/groups", { session: lender.session, body: { name: "e2e limit notes" } }), 201, "create group");
      for (const u of [member, other]) {
        must(await call("POST", `/groups/${group.id}/members`, { session: lender.session, body: { user_id: u.id } }), 201, "add member");
      }
      const model = "e2e-limitnote-group";
      const { provider } = await createMockProvider(lender, [model]);
      const share = await createShare(lender, provider.id, { groupId: group.id }, { models: [model], request_limit: 1 });
      must(await chat(member.key, `${share.id}/${model}`), 200, "member's request");

      const reached = notice("share_limit_reached", share.id);
      expect(await noticesOnceSettled([lender, member, other], 1)).toEqual([[reached], [reached], [reached]]);
      expect(await limitNotices(outsider)).toEqual([]);
    },
    TEST_TIMEOUT_MS,
  );
});
