import { describe, expect, test } from "bun:test";
import {
  BASE,
  PRICED_MODEL,
  QUIET_MS,
  TEST_TIMEOUT_MS,
  befriend,
  chat,
  createGroup,
  createMockProvider,
  createShare,
  displayName,
  expectRejected,
  friendsPair,
  lend,
  listed,
  mockUpstream,
  must,
  newUser,
  poll,
  usd,
  type Json,
  type Pair,
  type User,
} from "./helpers";

const EXPIRES_IN_MS = 3_000;

const TITLES = {
  share_limit_near: "Share limit almost used",
  share_limit_reached: "Share limit reached",
  share_expired: "Share expired",
} as const;
type Kind = keyof typeof TITLES;
type Limit = "USD" | "request";
type Names = { lender: string; provider: string } & ({ borrower: string } | { group: string });

function event(kind: Kind, limit?: Limit): string {
  if (kind === "share_limit_near") return `is close to its ${limit} limit`;
  if (kind === "share_limit_reached") return `reached its ${limit} limit`;
  return "expired";
}

const until = (share: Json) => ` until ${new Date(share.terms.ends_at).toISOString().slice(0, 16).replace("T", " ")} UTC`;

function told(kind: Kind, shareId: string, names: Names, limit?: Limit, granteeUntil = ""): { lender: Json; grantee: Json } {
  const what = event(kind, limit);
  const suffix = "group" in names ? ` The share is with the group "${names.group}".` : "";
  const whose = "group" in names ? "The share" : `${names.borrower}'s share`;
  const notice = (body: string) => ({ kind, title: TITLES[kind], body: body + suffix, subject: { type: "share", id: shareId } });
  return {
    lender: notice(`${whose} of your ${names.provider} ${what}.`),
    grantee: notice(`Your share of ${names.provider}${granteeUntil} from ${names.lender} ${what}.`),
  };
}

async function pairNames(p: Pair, provider: Json): Promise<Names> {
  return { lender: await displayName(p.lender), borrower: await displayName(p.borrower), provider: provider.display_name };
}

async function shareNotices(user: User, kinds: Kind[]): Promise<Json[]> {
  return (await listed(user, "/notifications"))
    .filter((n) => (kinds as string[]).includes(n.kind))
    .map((n) => ({ kind: n.kind, title: n.title, body: n.body, subject: { type: n.subject?.type, id: n.subject?.id } }));
}

const limitNotices = (user: User) => shareNotices(user, ["share_limit_near", "share_limit_reached"]);

async function noticesOnceSettled(users: User[], count: number): Promise<Json[][]> {
  await poll(
    `${count} limit notifications each`,
    () => Promise.all(users.map(limitNotices)),
    (lists) => lists.every((l) => l.length >= count),
  );
  await Bun.sleep(QUIET_MS);
  return Promise.all(users.map(limitNotices));
}

describe.skipIf(!BASE)("share limit and expiry notifications", () => {
  test(
    "request_limit 11: near once when requests_used crosses 80%, reached once at the limit, nothing for a refused request",
    async () => {
      const p = await friendsPair();
      const model = "e2e-limitnote-count";
      // 80% of 11 is 8.8: no request lands exactly on it, and two fall between it and the limit.
      const lent = await lend(p, [model], { models: [model], request_limit: 11 });
      const send = async (n: number) => must(await chat(p.borrower.key, `${lent.share.id}/${model}`), 200, `request ${n}`);
      const users = [p.lender, p.borrower];
      const names = await pairNames(p, lent.provider);
      const near = told("share_limit_near", lent.share.id, names, "request");
      const reached = told("share_limit_reached", lent.share.id, names, "request");

      for (let n = 1; n <= 8; n++) await send(n);
      await Bun.sleep(QUIET_MS);
      expect(await Promise.all(users.map(limitNotices))).toEqual([[], []]);

      await send(9);
      expect(await noticesOnceSettled(users, 1)).toEqual([[near.lender], [near.grantee]]);

      await send(10);
      await Bun.sleep(QUIET_MS);
      expect(await Promise.all(users.map(limitNotices))).toEqual([[near.lender], [near.grantee]]);

      await send(11);
      expect(await noticesOnceSettled(users, 2)).toEqual([
        [reached.lender, near.lender],
        [reached.grantee, near.grantee],
      ]);

      expectRejected(await chat(p.borrower.key, `${lent.share.id}/${model}`), 402, "limit_exhausted");
      await Bun.sleep(QUIET_MS);
      expect(await Promise.all(users.map(limitNotices))).toEqual([
        [reached.lender, near.lender],
        [reached.grantee, near.grantee],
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
      const reached = told("share_limit_reached", lent.share.id, await pairNames(p, lent.provider), "request");
      expect(await noticesOnceSettled([p.lender, p.borrower], 1)).toEqual([[reached.lender], [reached.grantee]]);
    },
    TEST_TIMEOUT_MS,
  );

  test(
    "a borrower who holds another share of the same provider from the lender is told the end of the share that reached its limit; the lender's notice is unchanged",
    async () => {
      const p = await friendsPair();
      const model = "e2e-limitnote-twin";
      const lent = await lend(p, [model], { models: [model], request_limit: 1 });
      await createShare(p.lender, lent.provider.id, p.borrower, { models: [model], ends_at: new Date(Date.now() + 7_200_000).toISOString() });
      must(await chat(p.borrower.key, `${lent.share.id}/${model}`), 200, "request 1");
      const reached = told("share_limit_reached", lent.share.id, await pairNames(p, lent.provider), "request", until(lent.share));
      expect(await noticesOnceSettled([p.lender, p.borrower], 1)).toEqual([[reached.lender], [reached.grantee]]);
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
      const names = await pairNames(p, lent.provider);
      const near = told("share_limit_near", lent.share.id, names, "USD");
      const reached = told("share_limit_reached", lent.share.id, names, "USD");
      try {
        // The rate card prices an input token at 1000 nano-USD: 0.85 USD, then 0.2 USD more.
        mock.setScenario(PRICED_MODEL, { usage: { prompt_tokens: 850_000, completion_tokens: 0 } });
        must(await chat(p.borrower.key, `${lent.share.id}/${PRICED_MODEL}`), 200, "request to 85%");
        expect(await noticesOnceSettled(users, 1)).toEqual([[near.lender], [near.grantee]]);

        mock.setScenario(PRICED_MODEL, { usage: { prompt_tokens: 200_000, completion_tokens: 0 } });
        must(await chat(p.borrower.key, `${lent.share.id}/${PRICED_MODEL}`), 200, "request past the limit");
        expect(await noticesOnceSettled(users, 2)).toEqual([
          [reached.lender, near.lender],
          [reached.grantee, near.grantee],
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
      const group = await createGroup(lender, [member, other], "e2e limit notes");
      const model = "e2e-limitnote-group";
      const { provider } = await createMockProvider(lender, [model]);
      const share = await createShare(lender, provider.id, { groupId: group.id }, { models: [model], request_limit: 1 });
      must(await chat(member.key, `${share.id}/${model}`), 200, "member's request");

      const reached = told("share_limit_reached", share.id, { lender: await displayName(lender), provider: provider.display_name, group: group.name }, "request");
      expect(await noticesOnceSettled([lender, member, other], 1)).toEqual([[reached.lender], [reached.grantee], [reached.grantee]]);
      expect(await limitNotices(outsider)).toEqual([]);
    },
    TEST_TIMEOUT_MS,
  );

  test(
    "a share passing ends_at sends share_expired to the lender and the borrower",
    async () => {
      const p = await friendsPair();
      const model = "e2e-limitnote-expiry";
      const lent = await lend(p, [model], { models: [model], ends_at: new Date(Date.now() + EXPIRES_IN_MS).toISOString() });
      const expired = told("share_expired", lent.share.id, await pairNames(p, lent.provider));
      const expiryNotices = (user: User) => shareNotices(user, ["share_expired"]);

      await poll(
        "share_expired for both parties",
        () => Promise.all([p.lender, p.borrower].map(expiryNotices)),
        (lists) => lists.every((l) => l.length > 0),
        EXPIRES_IN_MS + 10_000,
      );
      await Bun.sleep(QUIET_MS);
      expect(await Promise.all([p.lender, p.borrower].map(expiryNotices))).toEqual([[expired.lender], [expired.grantee]]);
    },
    TEST_TIMEOUT_MS,
  );

  test(
    "a share passing ends_at while the borrower holds another share of the same provider from the lender names its end to the borrower only",
    async () => {
      const p = await friendsPair();
      const model = "e2e-limitnote-expiry-twin";
      const lent = await lend(p, [model], { models: [model], ends_at: new Date(Date.now() + EXPIRES_IN_MS).toISOString() });
      await createShare(p.lender, lent.provider.id, p.borrower, { models: [model] });
      const expired = told("share_expired", lent.share.id, await pairNames(p, lent.provider), undefined, until(lent.share));
      const expiryNotices = (user: User) => shareNotices(user, ["share_expired"]);

      await poll(
        "share_expired for both parties",
        () => Promise.all([p.lender, p.borrower].map(expiryNotices)),
        (lists) => lists.every((l) => l.length > 0),
        EXPIRES_IN_MS + 10_000,
      );
      await Bun.sleep(QUIET_MS);
      expect(await Promise.all([p.lender, p.borrower].map(expiryNotices))).toEqual([[expired.lender], [expired.grantee]]);
    },
    TEST_TIMEOUT_MS,
  );
});
