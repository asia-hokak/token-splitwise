import { beforeAll, describe, expect, test } from "bun:test";
import {
  BASE,
  TEST_TIMEOUT_MS,
  befriend,
  call,
  createMockProvider,
  createShare,
  displayName,
  expectRejected,
  listed,
  mockUpstream,
  must,
  newUser,
  type Json,
  type User,
} from "./helpers";

const MODEL = "e2e-visibility";

describe.skipIf(!BASE)("what friends and fellow group members see", () => {
  let host: User, owner: User, friend: User, member: User;
  let groupId: string;

  // Members are added only as the group owner's friends, so `member` shares a group with `owner` without being their friend.
  beforeAll(async () => {
    [host, owner, friend, member] = [await newUser(), await newUser(), await newUser(), await newUser()];
    await befriend(friend, owner);
    await befriend(host, owner);
    await befriend(host, member);
    groupId = must(await call("POST", "/groups", { session: host.session, body: { name: "e2e visibility" } }), 201, "create group").id;
    for (const user of [owner, member]) {
      must(await call("POST", `/groups/${groupId}/members`, { session: host.session, body: { user_id: user.id } }), 201, "add member");
    }
  }, TEST_TIMEOUT_MS);

  const provider = async (fields: Json) => (await createMockProvider(owner, [MODEL], fields)).provider.id as string;

  const seenBy = async (viewer: User, providerId: string, path = "/borrow") =>
    (await listed(viewer, path)).filter((b: Json) => b.provider?.id === providerId);

  const expectVisibleNotUsable = async (viewer: User, providerId: string) => {
    const entries = await seenBy(viewer, providerId);
    expect(entries).not.toEqual([]);
    expect(entries.map((b: Json) => b.usable)).toEqual(entries.map(() => false));
  };

  const expectHidden = async (viewer: User, providerId: string) => {
    expect(await seenBy(viewer, providerId)).toEqual([]);
    if (viewer === member) expect(await seenBy(viewer, providerId, `/borrow?group_id=${groupId}`)).toEqual([]);
  };

  test(
    "a private provider is hidden from a friend and from a fellow group member",
    async () => {
      const id = await provider({ visibility: "private" });
      await expectHidden(friend, id);
      await expectHidden(member, id);
    },
    TEST_TIMEOUT_MS,
  );

  test(
    "a friends provider is visible but not usable to a friend, and hidden from a group member who is not a friend",
    async () => {
      const id = await provider({ visibility: "friends" });
      await expectVisibleNotUsable(friend, id);
      await expectHidden(member, id);
    },
    TEST_TIMEOUT_MS,
  );

  test(
    "a groups provider is visible but not usable to a member of its group who is not the owner's friend, and hidden from the owner's friend outside it",
    async () => {
      const id = await provider({ visibility: "groups", visible_group_ids: [groupId] });
      await expectVisibleNotUsable(member, id);
      await expectHidden(friend, id);
    },
    TEST_TIMEOUT_MS,
  );

  test(
    "a private provider is visible to a friend holding a live share on it, and hidden again once that share is revoked",
    async () => {
      const id = await provider({ visibility: "private" });
      const share = await createShare(owner, id, friend, { models: [MODEL] });
      expect(await seenBy(friend, id)).not.toEqual([]);
      must(await call("POST", `/shares/${share.id}/revoke`, { session: owner.session }), 200, "revoke share");
      await expectHidden(friend, id);
    },
    TEST_TIMEOUT_MS,
  );

  test(
    "a visibility PATCH applies to the next listing, in both directions",
    async () => {
      const id = await provider({ visibility: "private" });
      const patch = async (visibility: string) =>
        must(await call("PATCH", `/providers/${id}`, { session: owner.session, body: { visibility } }), 200, `set ${visibility}`);
      await expectHidden(friend, id);
      await patch("friends");
      await expectVisibleNotUsable(friend, id);
      await patch("private");
      await expectHidden(friend, id);
    },
    TEST_TIMEOUT_MS,
  );

  test(
    "creating a groups provider needs a non-empty visible_group_ids of groups the owner belongs to",
    async () => {
      const mock = await mockUpstream();
      const foreignGroupId = must(await call("POST", "/groups", { session: friend.session, body: { name: "e2e foreign" } }), 201, "create group").id;
      for (const ids of [undefined, [], [foreignGroupId]]) {
        const res = await call("POST", "/providers", {
          session: owner.session,
          body: { kind: "openai_compatible", display_name: "e2e refused", base_url: `${mock.url}/v1`, credential: "mock-cred-refused", models: [MODEL], visibility: "groups", visible_group_ids: ids },
        });
        expectRejected(res, 400, "validation_failed");
      }
    },
    TEST_TIMEOUT_MS,
  );

  test(
    "a PATCH that leaves visibility groups keeps visible_group_ids, and one to friends clears it",
    async () => {
      const id = await provider({ visibility: "groups", visible_group_ids: [groupId] });
      const patch = (body: Json) => call("PATCH", `/providers/${id}`, { session: owner.session, body });
      const groupIds = async () => must(await call("GET", `/providers/${id}`, { session: owner.session }), 200, "get provider").visible_group_ids ?? [];
      must(await patch({ display_name: "e2e renamed" }), 200, "rename");
      must(await patch({ visibility: "groups" }), 200, "stay groups");
      expect(await groupIds()).toEqual([groupId]);
      await expectVisibleNotUsable(member, id);
      expectRejected(await patch({ visible_group_ids: [] }), 400, "validation_failed");
      expect(await groupIds()).toEqual([groupId]);

      must(await patch({ visibility: "friends" }), 200, "set friends");
      expect(await groupIds()).toEqual([]);
      await expectHidden(member, id);
      await expectVisibleNotUsable(friend, id);
      expectRejected(await patch({ visibility: "groups" }), 400, "validation_failed");
    },
    TEST_TIMEOUT_MS,
  );

  const foreignGroup = async () => must(await call("POST", "/groups", { session: friend.session, body: { name: "e2e foreign" } }), 201, "create group").id;
  const formerGroup = async (remover: User) => {
    const id = must(await call("POST", "/groups", { session: host.session, body: { name: "e2e former" } }), 201, "create group").id;
    must(await call("POST", `/groups/${id}/members`, { session: host.session, body: { user_id: owner.id } }), 201, "add owner");
    must(await call("DELETE", `/groups/${id}/members/${owner.id}`, { session: remover.session }), 204, "take owner out");
    return id;
  };

  test.each([
    ["a group the owner was never in", async () => [await foreignGroup()]],
    ["a group the owner left", async () => [await formerGroup(owner)]],
    ["a group the owner was removed from", async () => [await formerGroup(host)]],
    ["a foreign group next to the owner's own", async () => [groupId, await foreignGroup()]],
  ])(
    "a PATCH whose visible_group_ids names %s is 400 validation_failed and leaves visibility and visible_group_ids unchanged",
    async (_, groupIds) => {
      const id = await provider({ visibility: "groups", visible_group_ids: [groupId] });
      const res = await call("PATCH", `/providers/${id}`, { session: owner.session, body: { visible_group_ids: await groupIds() } });
      expectRejected(res, 400, "validation_failed");
      const after = must(await call("GET", `/providers/${id}`, { session: owner.session }), 200, "get provider");
      expect({ visibility: after.visibility, visible_group_ids: after.visible_group_ids }).toEqual({ visibility: "groups", visible_group_ids: [groupId] });
    },
    TEST_TIMEOUT_MS,
  );

  const viaOf = async (viewer: User, providerId: string, path = "/borrow") =>
    (await seenBy(viewer, providerId, path)).map((b: Json) => ({ type: b.via?.type, id: b.via?.id }));
  const theOwner = () => [{ type: "user", id: owner.id }];
  const theGroup = () => [{ type: "group", id: groupId }];

  test(
    "via: a group share names its group, before the friendship that also makes a friends provider visible",
    async () => {
      const id = await provider({ visibility: "friends" });
      await createShare(owner, id, { groupId }, { models: [MODEL] });
      expect(await viaOf(host, id)).toEqual(theGroup());
      expect(await viaOf(member, id)).toEqual(theGroup());
      expect(await viaOf(friend, id)).toEqual(theOwner());
    },
    TEST_TIMEOUT_MS,
  );

  test(
    "via: a direct share names the friendship with the owner",
    async () => {
      const id = await provider({ visibility: "private" });
      await createShare(owner, id, friend, { models: [MODEL] });
      expect(await viaOf(friend, id)).toEqual(theOwner());
    },
    TEST_TIMEOUT_MS,
  );

  test(
    "via: a groups provider names the group even for a friend in it, the owner once a direct share covers that friend, and the group again with group_id",
    async () => {
      const id = await provider({ visibility: "groups", visible_group_ids: [groupId] });
      expect(await viaOf(member, id)).toEqual(theGroup());
      expect(await viaOf(host, id)).toEqual(theGroup());
      await createShare(owner, id, host, { models: [MODEL] });
      expect(await viaOf(host, id)).toEqual(theOwner());
      expect(await viaOf(host, id, `/borrow?group_id=${groupId}`)).toEqual(theGroup());
    },
    TEST_TIMEOUT_MS,
  );

  test(
    "every member's members list is exactly the group's members, with each one's user ref, joined_at and role: the creator owner, every added friend member",
    async () => {
      const everyone = [host, owner, member];
      const roleOf = (user: User) => (user === host ? "owner" : "member");
      const expected = await Promise.all(
        everyone.map(async (user) => ({
          user: { id: user.id, handle: user.handle, display_name: await displayName(user) },
          role: roleOf(user),
          joined_at: true,
        })),
      );
      for (const user of everyone) {
        expect(must(await call("GET", `/groups/${groupId}`, { session: user.session }), 200, "get group").my_role).toBe(roleOf(user));
      }
      const byId = (a: Json, b: Json) => a.user.id.localeCompare(b.user.id);
      for (const viewer of everyone) {
        const seen = (await listed(viewer, `/groups/${groupId}/members`)).map((m: Json) => ({
          user: { id: m.user?.id, handle: m.user?.handle, display_name: m.user?.display_name },
          role: m.role,
          joined_at: !Number.isNaN(Date.parse(m.joined_at)),
        }));
        expect(seen.sort(byId)).toEqual(expected.toSorted(byId));
      }
    },
    TEST_TIMEOUT_MS,
  );
});
