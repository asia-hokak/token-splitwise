import { beforeAll, describe, expect, test } from "bun:test";
import { BASE, type Json, TEST_TIMEOUT_MS, type User, befriend, createGroup, listed, newUser, sendFriendRequest } from "../../e2e/helpers";
import { selectOptions, slash, type Toast } from "./helpers";

const GROUP = "Plugin friends";

describe.skipIf(!BASE)("/friends against the server", () => {
  let a: User;
  let b: User;
  let aName: string;
  let bName: string;
  let group: Json;

  const friendIds = async (user: User) => (await listed(user, "/friends")).map((f) => f.user.id);
  const members = async () => (await listed(a, `/groups/${group.id}/members`)).map((m) => [m.user.id, m.role]);
  const toasts = (list: Toast[]) => list.map(({ title, message, variant }) => ({ title, message, variant }));

  beforeAll(async () => {
    [a, b] = [await newUser(), await newUser()];
    [aName, bName] = [`E2E ${a.handle}`, `E2E ${b.handle}`];
  });

  test(
    "a request sent by handle reaches B, who accepts it, and each then lists the other as a friend",
    async () => {
      const sent = await slash(a, "friends", ["Add a friend", b.handle]);
      expect(toasts(sent.toasts)).toEqual([{ title: "Add a friend", message: `Friend request sent to @${b.handle}.`, variant: "success" }]);
      const incoming = await listed(b, "/friend-requests?direction=incoming");
      expect(incoming.map((r) => [r.from.id, r.to.id, r.status])).toEqual([[a.id, b.id, "pending"]]);

      const accepted = await slash(b, "friends", ["Friend requests", aName, "Accept"]);
      expect(accepted.shown[0]?.title).toBe("Friends · 1 incoming request");
      expect(toasts(accepted.toasts)).toEqual([{ title: "Friend requests", message: `You and ${aName} are now friends.`, variant: "success" }]);
      expect(await friendIds(a)).toEqual([b.id]);
      expect(await friendIds(b)).toEqual([a.id]);
      expect(await listed(b, "/friend-requests?direction=incoming")).toEqual([]);

      const list = await slash(a, "friends", ["Friends", undefined]);
      expect(list.shown[0]?.title).toBe("Friends");
      expect(selectOptions(list.shown, "Friends · pick one to remove").map((o) => o.title)).toEqual([bName]);
    },
    TEST_TIMEOUT_MS,
  );

  test(
    "A creates a group with no description, adds B through Add a member, then removes B after confirming",
    async () => {
      const created = await slash(a, "friends", ["Groups", "Create a group", GROUP, ""]);
      expect(toasts(created.toasts)).toEqual([
        { title: "Groups", message: `Created ${GROUP}. Add friends to it from /friends → Groups.`, variant: "success" },
      ]);
      const groups = await listed(a, "/groups");
      expect(groups.map((g) => [g.name, g.description ?? "", g.my_role])).toEqual([[GROUP, "", "owner"]]);
      [group] = groups;

      const added = await slash(a, "friends", ["Groups", GROUP, "Add a member", bName]);
      expect(selectOptions(added.shown, GROUP)[0]?.title).toBe("Add a member");
      expect(toasts(added.toasts)).toEqual([{ title: GROUP, message: `Added ${bName}.`, variant: "success" }]);
      expect((await members()).sort()).toEqual([[a.id, "owner"], [b.id, "member"]].sort());

      const removed = await slash(a, "friends", ["Groups", GROUP, bName, "Remove member"]);
      expect(selectOptions(removed.shown, "Groups").find((o) => o.title === GROUP)?.description).toBe("2 members · owner");
      expect(removed.shown.at(-1)?.title).toStartWith(`Remove ${bName}?\n`);
      expect(removed.shown.at(-1)?.options?.map((o) => o.title)).toEqual(["Cancel", "Remove member"]);
      expect(toasts(removed.toasts)).toEqual([{ title: GROUP, message: `Removed ${bName}.`, variant: "success" }]);
      expect(await members()).toEqual([[a.id, "owner"]]);
    },
    TEST_TIMEOUT_MS,
  );

  test(
    "A cancels removing B in the select that lists Cancel first, and B stays a friend",
    async () => {
      const kept = await slash(a, "friends", ["Friends", bName, "Cancel"]);
      expect(kept.shown.at(-1)?.options?.map((o) => o.title)).toEqual(["Cancel", "Remove friend"]);
      expect(kept.toasts).toEqual([]);
      expect(await friendIds(a)).toEqual([b.id]);
    },
    TEST_TIMEOUT_MS,
  );

  test(
    "A removes B as a friend after confirming, and neither lists the other any more",
    async () => {
      const removed = await slash(a, "friends", ["Friends", bName, "Remove friend"]);
      expect(removed.shown.at(-1)?.title).toStartWith(`Remove ${bName}?\n`);
      expect(toasts(removed.toasts)).toEqual([{ title: "Friends", message: `Removed ${bName}.`, variant: "success" }]);
      expect(await friendIds(a)).toEqual([]);
      expect(await friendIds(b)).toEqual([]);
    },
    TEST_TIMEOUT_MS,
  );

  test(
    "C's request, declined by its recipient, leaves both request lists empty and makes no friendship",
    async () => {
      const [c, recipient] = [await newUser(), await newUser()];
      await sendFriendRequest(c, recipient);

      const declined = await slash(recipient, "friends", ["Friend requests", `E2E ${c.handle}`, "Decline", "Decline request"]);
      expect(declined.shown.at(-1)?.title).toBe(
        `Decline E2E ${c.handle}'s friend request?\n@${c.handle} is not notified and can send you a new request later.`,
      );
      expect(declined.shown.at(-1)?.options?.map((o) => o.title)).toEqual(["Cancel", "Decline request"]);
      expect(toasts(declined.toasts)).toEqual([{ title: "Friend requests", message: `Declined E2E ${c.handle}'s request.`, variant: "success" }]);
      expect(await listed(recipient, "/friend-requests?direction=incoming")).toEqual([]);
      expect(await listed(c, "/friend-requests?direction=outgoing")).toEqual([]);
      expect(await friendIds(recipient)).toEqual([]);
      expect(await friendIds(c)).toEqual([]);
    },
    TEST_TIMEOUT_MS,
  );

  test(
    "a member leaves a group after confirming; the owner's own row offers no action",
    async () => {
      const [owner, member] = [await newUser(), await newUser()];
      const [ownerName, memberName] = [`E2E ${owner.handle}`, `E2E ${member.handle}`];
      await befriend(owner, member);
      const team = await createGroup(owner, [member], "Plugin leave");
      const memberIds = async () => (await listed(owner, `/groups/${team.id}/members`)).map((m) => m.user.id).sort();

      const ownRow = await slash(owner, "friends", ["Groups", team.name, ownerName]);
      expect(selectOptions(ownRow.shown, team.name).find((o) => o.title === ownerName)?.footer).toBeUndefined();
      expect(ownRow.shown.at(-1)?.title).toBe(team.name);
      expect(ownRow.toasts).toEqual([]);
      expect(await memberIds()).toEqual([owner.id, member.id].sort());

      const leaving = await slash(member, "friends", ["Groups", team.name, memberName, "Leave group"]);
      const footers = Object.fromEntries(selectOptions(leaving.shown, team.name).map((o) => [o.title, o.footer]));
      expect(footers).toEqual({ [ownerName]: undefined, [memberName]: "leave" });
      expect(leaving.shown.at(-1)?.title).toStartWith(`Leave ${team.name}?\n`);
      expect(toasts(leaving.toasts)).toEqual([{ title: team.name, message: `You left ${team.name}.`, variant: "success" }]);
      expect(await memberIds()).toEqual([owner.id]);
    },
    TEST_TIMEOUT_MS,
  );
});
