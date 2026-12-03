import { describe, expect, test } from "bun:test";
import {
  BASE,
  QUIET_MS,
  TEST_TIMEOUT_MS,
  befriend,
  call,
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
  type User,
} from "./helpers";

const REVOKED = "Share revoked";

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

async function groupWithLendingMember(slug: string) {
  const [owner, lender, member] = [await newUser(), await newUser(), await newUser()];
  await Promise.all([befriend(lender, owner), befriend(member, owner)]);
  const group = must(await call("POST", "/groups", { session: owner.session, body: { name: `e2e "notices" ${randomHex(3)}` } }), 201, "create group");
  for (const user of [lender, member]) {
    must(await call("POST", `/groups/${group.id}/members`, { session: owner.session, body: { user_id: user.id } }), 201, "add member");
  }
  const model = `e2e-notice-${slug}`;
  const { provider } = await createMockProvider(lender, [model]);
  const share = await createShare(lender, provider.id, { groupId: group.id }, { models: [model] });
  const body = `${await displayName(lender)} is no longer in the group, so your share of ${provider.display_name} ended.`;
  const suffix = ` The share is with the group "${group.name}".`;
  return { owner, lender, member, group, share, suffix, provider: provider.display_name as string, noLongerInGroup: { title: REVOKED, body: body + suffix } };
}

const LENDER_ACTIONS = [
  { method: "PATCH", path: "", body: { request_limit: 10 }, title: "Share updated", did: "changed the terms of" },
  { method: "POST", path: "/pause", title: "Share paused", did: "paused" },
  { method: "POST", path: "/resume", title: "Share resumed", did: "resumed" },
  { method: "POST", path: "/revoke", title: REVOKED, did: "revoked" },
];

async function expectEachLenderActionTold(lender: User, share: Json, grantees: User[], suffix = ""): Promise<void> {
  const name = await displayName(lender);
  const told: Json[] = [];
  for (const { method, path, body, title, did } of LENDER_ACTIONS) {
    must(await call(method, `/shares/${share.id}${path}`, { session: lender.session, body }), 200, title);
    told.unshift({ title, body: `${name} ${did} your share of ${share.provider.display_name}.${suffix}` });
    await expectTold(share.id, [...grantees.map((user): [User, Json[]] => [user, told]), [lender, []]]);
  }
}

describe.skipIf(!BASE)("share_changed notices", () => {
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
  const newShare = async (lender: User, share: Json, suffix = "") => ({
    title: "New share",
    body: `${await displayName(lender)} shared ${share.provider.display_name} with you.${suffix}`,
  });

  test(
    "a direct share tells the borrower, and the lender gets nothing",
    async () => {
      const p = await friendsPair();
      const model = "e2e-notice-created";
      const { share } = await lend(p, [model], { models: [model] });
      await expectTold(share.id, [[p.borrower, [await newShare(p.lender, share)]], [p.lender, []]], "share_created");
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
});
