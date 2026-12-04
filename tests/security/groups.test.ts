import { beforeAll, describe, expect, test } from "bun:test";
import {
  BASE,
  befriend,
  call,
  createGroup,
  createProvider,
  errorOf,
  expectNotFound,
  expectStatus,
  inOneDay,
  listIds,
  listItems,
  MODEL,
  registerUser,
  type User,
} from "./helpers";

// Non-members get 404 (NotFound: not visible); members without the owner/admin role get 403.
describe.skipIf(!BASE)("group isolation", () => {
  let A: User, B: User, C: User, D: User, E: User;
  let g1: string, g2: string;
  let g1Name: string;
  let bProviderId: string;
  let g2OnlyProviderId: string;

  beforeAll(async () => {
    [A, B, C, D, E] = [await registerUser(), await registerUser(), await registerUser(), await registerUser(), await registerUser()];
    await befriend(A, B);
    await befriend(C, D);
    // E is a friend of both, so B's add can only be refused for B's role.
    await befriend(A, E);
    await befriend(B, E);
    g1 = await createGroup(A, [B]);
    g2 = await createGroup(C, [D]);
    const g1Res = await call("GET", `/groups/${g1}`, { token: A.token });
    expectStatus(g1Res, 200);
    g1Name = g1Res.body.name;
    bProviderId = (await createProvider(B)).id;
    g2OnlyProviderId = (await createProvider(C, { visibility: "groups", visible_group_ids: [g2] })).id;
  });

  const memberIds = async (owner: User, groupId: string) =>
    (await listItems(owner, `/groups/${groupId}/members`)).map((m) => m.user.id);

  test("B cannot GET G2 (404)", async () => {
    expectNotFound(await call("GET", `/groups/${g2}`, { token: B.token }));
  });

  test("B cannot list G2's members (404)", async () => {
    expectNotFound(await call("GET", `/groups/${g2}/members`, { token: B.token }));
  });

  test("B's GET /groups never contains G2", async () => {
    expect(await listIds(D, "/groups")).toContain(g2);
    expect(await listIds(B, "/groups")).not.toContain(g2);
  });

  test("B cannot add itself to G2 (404) and is not a member afterwards", async () => {
    expectNotFound(await call("POST", `/groups/${g2}/members`, { token: B.token, body: { user_id: B.id } }));
    expect(await memberIds(C, g2)).not.toContain(B.id);
  });

  test("B cannot PATCH G2 (404)", async () => {
    expectNotFound(await call("PATCH", `/groups/${g2}`, { token: B.token, body: { name: "sec pwned" } }));
  });

  test("B cannot remove D from G2 (404) and D stays a member", async () => {
    expectNotFound(await call("DELETE", `/groups/${g2}/members/${D.id}`, { token: B.token }));
    expect(await memberIds(C, g2)).toContain(D.id);
  });

  test("member B cannot PATCH G1 it does not own (403) and the name is unchanged", async () => {
    expectStatus(await call("PATCH", `/groups/${g1}`, { token: B.token, body: { name: "sec pwned" } }), 403);
    const after = await call("GET", `/groups/${g1}`, { token: A.token });
    expect(after.body.name).toBe(g1Name);
  });

  test("member B cannot remove owner A from G1 (403) and A stays a member", async () => {
    expectStatus(await call("DELETE", `/groups/${g1}/members/${A.id}`, { token: B.token }), 403);
    expect(await memberIds(A, g1)).toContain(A.id);
  });

  test("member B cannot add its friend E to G1 (403 forbidden) and the members are unchanged", async () => {
    const before = (await memberIds(A, g1)).sort();
    const res = await call("POST", `/groups/${g1}/members`, { token: B.token, body: { user_id: E.id } });
    expectStatus(res, 403);
    expect(errorOf(res).code).toBe("forbidden");
    expect((await memberIds(A, g1)).sort()).toEqual(before);
  });

  test("owner A cannot add C, who is not A's friend, to G1 (404) and the members are unchanged", async () => {
    const before = (await memberIds(A, g1)).sort();
    expectNotFound(await call("POST", `/groups/${g1}/members`, { token: A.token, body: { user_id: C.id } }));
    expect((await memberIds(A, g1)).sort()).toEqual(before);
  });

  test('owner A cannot leave G1 (409 conflict: "The owner cannot leave their own group"), and G1 and its members are unchanged', async () => {
    const members = async () => (await listItems(A, `/groups/${g1}/members`)).map((m) => `${m.user.id}:${m.role}`).sort();
    const before = await members();
    const res = await call("DELETE", `/groups/${g1}/members/${A.id}`, { token: A.token });
    expectStatus(res, 409);
    expect(errorOf(res).code).toBe("conflict");
    expect((await call("GET", `/groups/${g1}`, { token: A.token })).body).toMatchObject({ name: g1Name, my_role: "owner" });
    expect(await members()).toEqual(before);
  });

  const shareTo = (groupId: string) => ({
    token: B.token,
    body: { provider_id: bProviderId, grantee: { type: "group", id: groupId }, approval_mode: "auto", ends_at: inOneDay(), models: [MODEL] },
  });

  test("B can share its provider with its own group G1 (control)", async () => {
    expectStatus(await call("POST", "/shares", shareTo(g1)), 201);
  });

  test("B cannot share its provider with G2 (404)", async () => {
    expectNotFound(await call("POST", "/shares", shareTo(g2)));
  });

  test("member D sees the G2-only provider in /borrow (control)", async () => {
    expect((await listItems(D, "/borrow")).map((b) => b.provider.id)).toContain(g2OnlyProviderId);
  });

  test("member D cannot create a share on C's G2-only provider (404) and no share on it exists", async () => {
    const res = await call("POST", "/shares", {
      token: D.token,
      body: { provider_id: g2OnlyProviderId, grantee: { type: "group", id: g2 }, approval_mode: "auto", ends_at: inOneDay(), models: [MODEL] },
    });
    expectNotFound(res);
    for (const user of [C, D]) {
      expect((await listItems(user, "/shares")).map((s) => s.provider.id)).not.toContain(g2OnlyProviderId);
    }
  });

  test("B does not see the G2-only provider in /borrow", async () => {
    expect((await listItems(B, "/borrow")).map((b) => b.provider.id)).not.toContain(g2OnlyProviderId);
  });

  test('B, not in G2, gets 404 not_found for /borrow?group_id=G2 ("404 if you are not a member")', async () => {
    expectNotFound(await call("GET", `/borrow?group_id=${g2}`, { token: B.token }));
  });

  test("B cannot ask for access to the G2-only provider (404)", async () => {
    const res = await call("POST", "/share-requests", {
      token: B.token,
      body: { provider_id: g2OnlyProviderId, terms: { ends_at: inOneDay(), models: [MODEL] } },
    });
    expectNotFound(res);
  });
});
