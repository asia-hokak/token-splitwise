import { describe, expect, test } from "bun:test";
import {
  BASE,
  QUIET_MS,
  TEST_TIMEOUT_MS,
  addMember,
  befriend,
  call,
  chat,
  createGroup,
  createMockProvider,
  createShare,
  displayName,
  friendsPair,
  lend,
  listed,
  must,
  newUser,
  poll,
  randomHex,
  type Json,
  type ShareTerms,
  type User,
} from "./helpers";

const REVOKED = "Share revoked";
const ASK_HOW = "; ask for access with /borrow or on the Borrow page.";
const startsSoon = () => ({ starts_at: new Date(Date.now() + 3_000).toISOString() });

async function started(lender: User, share: Json, suffix = ""): Promise<Json> {
  return { title: "Share started", body: `Your share of ${share.provider.display_name} from ${await displayName(lender)} has started.${suffix}` };
}

async function shareNotices(user: User, shareId: string, kind: string): Promise<Json[]> {
  return (await listed(user, "/notifications"))
    .filter((n) => n.kind === kind && n.subject?.type === "share" && n.subject.id === shareId)
    .map((n) => ({ title: n.title, body: n.body }));
}

async function expectTold(shareId: string, told: [User, Json[]][], kind = "share_changed"): Promise<void> {
  const read = () => Promise.all(told.map(([user]) => shareNotices(user, shareId, kind)));
  await poll(
    `${kind} about share ${shareId} for every recipient`,
    read,
    (lists) => lists.every((list, i) => list.length >= told[i][1].length),
  );
  await Bun.sleep(QUIET_MS);
  expect(await read()).toEqual(told.map(([, notices]) => notices));
}

async function groupWithLendingMember(slug: string, terms: Partial<ShareTerms> = {}, approvalMode: "auto" | "ask" = "auto") {
  const [owner, lender, member] = [await newUser(), await newUser(), await newUser()];
  await Promise.all([befriend(lender, owner), befriend(member, owner)]);
  const group = await createGroup(owner, [lender, member], `e2e "notices" ${randomHex(3)}`);
  const model = `e2e-notice-${slug}`;
  const { provider } = await createMockProvider(lender, [model]);
  const share = await createShare(lender, provider.id, { groupId: group.id }, { models: [model], ...terms }, approvalMode);
  const body = `${await displayName(lender)} is no longer in the group, so your share of ${provider.display_name} ended.`;
  const suffix = ` The share is with the group "${group.name}".`;
  return { owner, lender, member, group, share, suffix, provider: provider.display_name as string, noLongerInGroup: { title: REVOKED, body: body + suffix } };
}

type LenderAction = { method: string; path: string; body?: Json; title: string; says: (lender: string, provider: string) => string };
const yourShare = (did: string) => (lender: string, provider: string) => `${lender} ${did} your share of ${provider}.`;
const UPDATED = "Share updated";

const LENDER_ACTIONS: LenderAction[] = [
  { method: "PATCH", path: "", body: { request_limit: 10 }, title: UPDATED, says: yourShare("changed the terms of") },
  { method: "POST", path: "/pause", title: "Share paused", says: yourShare("paused") },
  { method: "POST", path: "/resume", title: "Share resumed", says: yourShare("resumed") },
  { method: "POST", path: "/revoke", title: REVOKED, says: yourShare("revoked") },
];

const ASK_UPDATES: LenderAction[] = [
  { method: "PATCH", path: "", body: { approval_mode: "ask" }, title: UPDATED, says: (lender, provider) => `${lender} now approves each request for ${provider}${ASK_HOW}` },
  { method: "PATCH", path: "", body: { request_limit: 10 }, title: UPDATED, says: yourShare("changed the terms of") },
  { method: "PATCH", path: "", body: { approval_mode: "auto" }, title: UPDATED, says: yourShare("changed the terms of") },
];

async function expectEachLenderActionTold(lender: User, share: Json, grantees: User[], suffix = "", actions = LENDER_ACTIONS): Promise<void> {
  const name = await displayName(lender);
  const told: Json[] = [];
  for (const { method, path, body, title, says } of actions) {
    must(await call(method, `/shares/${share.id}${path}`, { session: lender.session, body }), 200, title);
    told.unshift({ title, body: says(name, share.provider.display_name) + suffix });
    await expectTold(share.id, [...grantees.map((user): [User, Json[]] => [user, told]), [lender, []]]);
  }
}

describe.skipIf(!BASE)("share_changed notices", () => {
  test(
    "a scheduled share tells the borrower once when it starts, not again after a request, and the lender gets nothing",
    async () => {
      const p = await friendsPair();
      const model = "e2e-notice-started";
      const { share } = await lend(p, [model], { models: [model], ...startsSoon() });
      const told: [User, Json[]][] = [
        [p.borrower, [await started(p.lender, share)]],
        [p.lender, []],
      ];
      await expectTold(share.id, told);
      must(await chat(p.borrower.key, `${share.id}/${model}`), 200, "request after starts_at");
      await expectTold(share.id, told);
    },
    TEST_TIMEOUT_MS,
  );

  test(
    "a scheduled group share tells every other member once when it starts, and the lender gets nothing",
    async () => {
      const g = await groupWithLendingMember("started");
      const model = "e2e-notice-started-group";
      const { provider } = await createMockProvider(g.lender, [model]);
      const share = await createShare(g.lender, provider.id, { groupId: g.group.id }, { models: [model], ...startsSoon() });
      const told = await started(g.lender, share, g.suffix);
      await expectTold(share.id, [
        [g.owner, [told]],
        [g.member, [told]],
        [g.lender, []],
      ]);
    },
    TEST_TIMEOUT_MS,
  );

  test(
    "a lender updating, pausing, resuming and revoking a direct share tells the borrower each time, and the lender gets nothing",
    async () => {
      const p = await friendsPair();
      const model = "e2e-notice-lender-actions";
      const { share } = await lend(p, [model], { models: [model] });
      await expectEachLenderActionTold(p.lender, share, [p.borrower]);
    },
    TEST_TIMEOUT_MS,
  );

  test(
    "a lender updating, pausing, resuming and revoking a group share tells every other member each time, and the lender gets nothing",
    async () => {
      const g = await groupWithLendingMember("lender-actions");
      await expectEachLenderActionTold(g.lender, g.share, [g.owner, g.member], g.suffix);
    },
    TEST_TIMEOUT_MS,
  );

  test(
    "a member who also holds a direct share of the same provider from the lender is told the end of the group share paused, resumed or revoked; the other member is not, and the lender gets nothing",
    async () => {
      const g = await groupWithLendingMember("twin");
      await befriend(g.member, g.lender);
      await createShare(g.lender, g.share.provider.id, g.member, { models: ["e2e-notice-twin"] });
      const name = await displayName(g.lender);
      const until = ` until ${new Date(g.share.terms.ends_at).toISOString().slice(0, 16).replace("T", " ")} UTC`;
      const [toMember, toOwner]: Json[][] = [[], []];
      for (const [path, title, did] of [["/pause", "Share paused", "paused"], ["/resume", "Share resumed", "resumed"], ["/revoke", REVOKED, "revoked"]]) {
        must(await call("POST", `/shares/${g.share.id}${path}`, { session: g.lender.session }), 200, title);
        toMember.unshift({ title, body: `${name} ${did} your share of ${g.provider}${until}.${g.suffix}` });
        toOwner.unshift({ title, body: `${name} ${did} your share of ${g.provider}.${g.suffix}` });
        await expectTold(g.share.id, [[g.member, [...toMember]], [g.owner, [...toOwner]], [g.lender, []]]);
      }
    },
    TEST_TIMEOUT_MS,
  );

  test(
    "a lender switching a direct share to ask says how to ask for access, and any other change is a plain update",
    async () => {
      const p = await friendsPair();
      const model = "e2e-notice-ask-update";
      const { share } = await lend(p, [model], { models: [model] });
      await expectEachLenderActionTold(p.lender, share, [p.borrower], "", ASK_UPDATES);
    },
    TEST_TIMEOUT_MS,
  );

  test(
    "a lender switching a group share to ask tells every other member how to ask for access, and any other change is a plain update",
    async () => {
      const g = await groupWithLendingMember("ask-update");
      await expectEachLenderActionTold(g.lender, g.share, [g.owner, g.member], g.suffix, ASK_UPDATES);
    },
    TEST_TIMEOUT_MS,
  );

  test(
    "a lender ending the friendship tells the borrower their share ended, and the lender gets nothing",
    async () => {
      const p = await friendsPair();
      const model = "e2e-notice-unfriend-lender";
      const lent = await lend(p, [model], { models: [model] });
      must(await call("DELETE", `/friends/${p.borrower.id}`, { session: p.lender.session }), 204, "lender unfriends");

      const body = `You and ${await displayName(p.lender)} are no longer friends, so your share of ${lent.provider.display_name} ended.`;
      await expectTold(lent.share.id, [
        [p.borrower, [{ title: REVOKED, body }]],
        [p.lender, []],
      ]);
    },
    TEST_TIMEOUT_MS,
  );

  test(
    "a borrower ending the friendship tells the lender their share with them ended, and the borrower gets nothing",
    async () => {
      const p = await friendsPair();
      const model = "e2e-notice-unfriend-borrower";
      const lent = await lend(p, [model], { models: [model] });
      must(await call("DELETE", `/friends/${p.lender.id}`, { session: p.borrower.session }), 204, "borrower unfriends");

      const body = `${await displayName(p.borrower)} ended your friendship, so your share of ${lent.provider.display_name} with them ended.`;
      await expectTold(lent.share.id, [
        [p.lender, [{ title: REVOKED, body }]],
        [p.borrower, []],
      ]);
    },
    TEST_TIMEOUT_MS,
  );

  test(
    "a lending member leaving tells every other member their share of it ended, and the leaver gets nothing",
    async () => {
      const g = await groupWithLendingMember("leave");
      must(await call("DELETE", `/groups/${g.group.id}/members/${g.lender.id}`, { session: g.lender.session }), 204, "lender leaves");

      await expectTold(g.share.id, [
        [g.owner, [g.noLongerInGroup]],
        [g.member, [g.noLongerInGroup]],
        [g.lender, []],
      ]);
    },
    TEST_TIMEOUT_MS,
  );

  test(
    "an owner removing a lending member tells the other members their share of it ended, and the owner gets nothing",
    async () => {
      const g = await groupWithLendingMember("remove");
      must(await call("DELETE", `/groups/${g.group.id}/members/${g.lender.id}`, { session: g.owner.session }), 204, "owner removes the lender");

      await expectTold(g.share.id, [
        [g.member, [g.noLongerInGroup]],
        [g.owner, []],
      ]);
    },
    TEST_TIMEOUT_MS,
  );

  test(
    "a lending member an owner removes is told once for each group share they lent, and the owner gets nothing",
    async () => {
      const g = await groupWithLendingMember("removed-lender");
      const model = "e2e-notice-removed-lender";
      const { provider } = await createMockProvider(g.lender, [model]);
      const second = await createShare(g.lender, provider.id, { groupId: g.group.id }, { models: [model] });
      must(await call("DELETE", `/groups/${g.group.id}/members/${g.lender.id}`, { session: g.owner.session }), 204, "owner removes the lender");

      const ended = (providerName: string) => ({
        title: "Removed from group",
        body: `You were removed from the group "${g.group.name}", so your share of ${providerName} with it ended.`,
      });
      await expectTold(g.share.id, [
        [g.lender, [ended(g.provider)]],
        [g.owner, []],
      ]);
      await expectTold(second.id, [
        [g.lender, [ended(provider.display_name)]],
        [g.owner, []],
      ]);
    },
    TEST_TIMEOUT_MS,
  );

  test(
    "a member an owner removes is told once for each group share they could use, and the owner gets nothing",
    async () => {
      const g = await groupWithLendingMember("removed");
      const model = "e2e-notice-removed-owner";
      const { provider } = await createMockProvider(g.owner, [model]);
      const ownerShare = await createShare(g.owner, provider.id, { groupId: g.group.id }, { models: [model] });
      must(await call("DELETE", `/groups/${g.group.id}/members/${g.member.id}`, { session: g.owner.session }), 204, "owner removes the member");

      // Contract: every group-share body ends with the group suffix "except "Removed from group", which already names the group".
      const removed = async (lender: User, providerName: string) => ({
        title: "Removed from group",
        body: `You were removed from the group "${g.group.name}", so you can no longer use ${await displayName(lender)}'s share of ${providerName}.`,
      });
      await expectTold(g.share.id, [
        [g.member, [await removed(g.lender, g.provider)]],
        [g.owner, []],
        [g.lender, []],
      ]);
      await expectTold(ownerShare.id, [
        [g.member, [await removed(g.owner, provider.display_name)]],
        [g.owner, []],
      ]);
    },
    TEST_TIMEOUT_MS,
  );
});

describe.skipIf(!BASE)("share_created notices", () => {
  // Contract: `share_created` "New share", to the grantee users: `<lender> shared <provider> with you.`
  const newShare = async (lender: User, share: Json, suffix = "", ending = ".") => ({
    title: "New share",
    body: `${await displayName(lender)} shared ${share.provider.display_name} with you${ending}${suffix}`,
  });
  const startsAt = new Date(Math.ceil(Date.now() / 60_000) * 60_000 + 3_600_000);
  const scheduled = { starts_at: startsAt.toISOString(), ends_at: new Date(startsAt.getTime() + 3_600_000).toISOString() };
  const starting = `, starting ${startsAt.toISOString().slice(0, 16).replace("T", " ")} UTC.`;
  const VARIANTS: [string, Partial<ShareTerms>, "auto" | "ask", string][] = [
    ["a scheduled share says when it starts", scheduled, "auto", starting],
    ["an ask share says how to ask for access", {}, "ask", ASK_HOW],
    ["a scheduled ask share says how to ask for access, not when it starts", scheduled, "ask", ASK_HOW],
  ];

  test(
    "a direct share tells the borrower, and neither the lender nor another friend of the lender gets anything",
    async () => {
      const p = await friendsPair();
      const otherFriend = await newUser();
      await befriend(otherFriend, p.lender);
      const model = "e2e-notice-created";
      const { share } = await lend(p, [model], { models: [model] });
      await expectTold(share.id, [[p.borrower, [await newShare(p.lender, share)]], [p.lender, []], [otherFriend, []]], "share_created");
    },
    TEST_TIMEOUT_MS,
  );

  test(
    "a group share tells only the members at the time other than the lender: not the lender's other friend, nor members who left or were removed, and a later member hears only of later changes",
    async () => {
      const [owner, lender, member, leaver, removed, outsider, later] = await Promise.all(Array.from({ length: 7 }, () => newUser()));
      await Promise.all([lender, member, leaver, removed, later].map((user) => befriend(user, owner)));
      await befriend(outsider, lender);
      const group = await createGroup(owner, [lender, member, leaver, removed], `e2e notices ${randomHex(3)}`);
      must(await call("DELETE", `/groups/${group.id}/members/${leaver.id}`, { session: leaver.session }), 204, "member leaves");
      must(await call("DELETE", `/groups/${group.id}/members/${removed.id}`, { session: owner.session }), 204, "owner removes a member");

      const model = "e2e-notice-created-members";
      const { provider } = await createMockProvider(lender, [model]);
      const share = await createShare(lender, provider.id, { groupId: group.id }, { models: [model] });
      const suffix = ` The share is with the group "${group.name}".`;
      const untold = (users: User[]) => users.map((user): [User, Json[]] => [user, []]);
      const created = await newShare(lender, share, suffix);
      await expectTold(share.id, [[owner, [created]], [member, [created]], ...untold([lender, outsider, leaver, removed, later])], "share_created");

      await addMember(owner, group.id, later);
      must(await call("PATCH", `/shares/${share.id}`, { session: lender.session, body: { request_limit: 10 } }), 200, "lender updates the share");
      const updated = { title: UPDATED, body: yourShare("changed the terms of")(await displayName(lender), provider.display_name) + suffix };
      await expectTold(share.id, [[owner, [updated]], [member, [updated]], [later, [updated]], ...untold([lender, outsider, leaver, removed])]);
      await expectTold(share.id, untold([later]), "share_created");
    },
    TEST_TIMEOUT_MS,
  );

  test(
    "a group share tells every other member, and the lender gets nothing",
    async () => {
      const g = await groupWithLendingMember("created");
      const told = await newShare(g.lender, g.share, g.suffix);
      await expectTold(g.share.id, [[g.owner, [told]], [g.member, [told]], [g.lender, []]], "share_created");
    },
    TEST_TIMEOUT_MS,
  );

  for (const [what, terms, approvalMode, ending] of VARIANTS) {
    test(
      `${what}, to the borrower and to every other group member, and the lender gets nothing`,
      async () => {
        const p = await friendsPair();
        const model = "e2e-notice-created-variant";
        const { provider } = await createMockProvider(p.lender, [model]);
        const share = await createShare(p.lender, provider.id, p.borrower, { models: [model], ...terms }, approvalMode);
        await expectTold(share.id, [[p.borrower, [await newShare(p.lender, share, "", ending)]], [p.lender, []]], "share_created");

        const g = await groupWithLendingMember("created-variant", terms, approvalMode);
        const told = await newShare(g.lender, g.share, g.suffix, ending);
        await expectTold(g.share.id, [[g.owner, [told]], [g.member, [told]], [g.lender, []]], "share_created");
      },
      TEST_TIMEOUT_MS,
    );
  }
});
