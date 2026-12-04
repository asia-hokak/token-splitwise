import { beforeAll, describe, expect, test } from "bun:test";
import {
  BASE,
  befriend,
  call,
  createApiKey,
  createGroup,
  createProvider,
  createShare,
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

const money = (amount: string) => ({ amount, currency: "USD" });

// Contract NotFound: a forbidden object is indistinguishable from a missing one, so 404 not 403.
describe.skipIf(!BASE)("object authorization between users", () => {
  let A: User, B: User, C: User;
  let targetProvider: Record<string, any>;
  let shareToC: Record<string, any>;
  let shareRequestId: string;
  let pendingSettlementId: string;
  let confirmedSettlementId: string;
  let aNotificationIds: string[];

  beforeAll(async () => {
    [A, B, C] = [await registerUser(), await registerUser(), await registerUser()];
    // B and C send the requests so that A receives notifications.
    await befriend(B, A);
    await befriend(C, A);

    targetProvider = await createProvider(A);
    const p2 = await createProvider(A);
    const p3 = await createProvider(A);
    shareToC = await createShare(A, p2.id, { type: "user", id: C.id });

    const asked = await call("POST", "/share-requests", {
      token: C.token,
      body: { provider_id: p3.id, terms: { ends_at: inOneDay(), models: [MODEL] } },
    });
    expectStatus(asked, 201);
    shareRequestId = asked.body.id;

    const pending = await call("POST", "/settlements", { token: A.token, body: { to_user_id: C.id, amount: money("1.00") } });
    expectStatus(pending, 201);
    pendingSettlementId = pending.body.id;
    const toConfirm = await call("POST", "/settlements", { token: A.token, body: { to_user_id: C.id, amount: money("2.00") } });
    expectStatus(toConfirm, 201);
    confirmedSettlementId = toConfirm.body.id;
    expectStatus(await call("POST", `/settlements/${confirmedSettlementId}/confirm`, { token: C.token }), 200);

    aNotificationIds = (await listItems(A, "/notifications?unread=true")).map((n) => n.id);
    if (aNotificationIds.length === 0) throw new Error("setup: A has no unread notifications after two friend requests");
  });

  async function shareStatus(): Promise<string> {
    const res = await call("GET", `/shares/${shareToC.id}`, { token: A.token });
    expectStatus(res, 200);
    return res.body.status;
  }

  async function shareRequest(): Promise<Record<string, any>> {
    const item = (await listItems(A, "/share-requests?direction=incoming")).find((r) => r.id === shareRequestId);
    if (!item) throw new Error("A's incoming share requests lost the request");
    return item;
  }

  async function shareRequestStatus(): Promise<string> {
    return (await shareRequest()).status;
  }

  async function expectShareRequestUntouched(): Promise<void> {
    const item = await shareRequest();
    expect(item.status).toBe("pending");
    expect(item.counter_terms ?? null).toBeNull();
    expect(item.share_id ?? null).toBeNull();
  }

  async function settlementStatus(): Promise<string> {
    const item = (await listItems(A, "/settlements")).find((s) => s.id === pendingSettlementId);
    if (!item) throw new Error("A's settlements lost the pending settlement");
    return item.status;
  }

  test("B cannot GET A's provider (404)", async () => {
    expectNotFound(await call("GET", `/providers/${targetProvider.id}`, { token: B.token }));
  });

  test("B cannot PATCH A's provider (404) and it stays unchanged", async () => {
    expectNotFound(await call("PATCH", `/providers/${targetProvider.id}`, { token: B.token, body: { display_name: "sec pwned" } }));
    const after = await call("GET", `/providers/${targetProvider.id}`, { token: A.token });
    expectStatus(after, 200);
    expect(after.body.display_name).toBe(targetProvider.display_name);
  });

  test("B cannot DELETE A's provider (404) and it still exists", async () => {
    expectNotFound(await call("DELETE", `/providers/${targetProvider.id}`, { token: B.token }));
    expectStatus(await call("GET", `/providers/${targetProvider.id}`, { token: A.token }), 200);
  });

  test("B, not a grantee, cannot GET A's share to C (404)", async () => {
    expectNotFound(await call("GET", `/shares/${shareToC.id}`, { token: B.token }));
  });

  test("B cannot PATCH A's share to C (404) and its terms stay unchanged", async () => {
    const res = await call("PATCH", `/shares/${shareToC.id}`, { token: B.token, body: { models: ["sec-other"] } });
    expectNotFound(res);
    const after = await call("GET", `/shares/${shareToC.id}`, { token: A.token });
    expect(after.body.terms.models).toEqual([MODEL]);
  });

  test.each(["pause", "resume", "revoke"])("B cannot %s A's share to C (404) and it stays active", async (action) => {
    expectNotFound(await call("POST", `/shares/${shareToC.id}/${action}`, { token: B.token }));
    expect(await shareStatus()).toBe("active");
  });

  test("grantee C can GET the share (control)", async () => {
    expectStatus(await call("GET", `/shares/${shareToC.id}`, { token: C.token }), 200);
  });

  test("grantee C cannot PATCH the lender's share (404) and its terms stay unchanged", async () => {
    const res = await call("PATCH", `/shares/${shareToC.id}`, { token: C.token, body: { ends_at: inOneDay(), models: ["sec-other"] } });
    expectNotFound(res);
    const after = await call("GET", `/shares/${shareToC.id}`, { token: A.token });
    expect(after.body.terms.models).toEqual([MODEL]);
  });

  test.each(["pause", "revoke"])("grantee C cannot %s the lender's share (404) and it stays active", async (action) => {
    expectNotFound(await call("POST", `/shares/${shareToC.id}/${action}`, { token: C.token }));
    expect(await shareStatus()).toBe("active");
  });

  test("B's /borrow does not expose A's share to C, and A's provider is not usable by B", async () => {
    const items = await listItems(B, "/borrow");
    expect(items.some((b) => b.share?.id === shareToC.id)).toBe(false);
    const p2Entry = items.find((b) => b.provider.id === shareToC.provider.id);
    if (p2Entry) expect(p2Entry.usable).toBe(false);
  });

  test.each(["accept", "decline"])("B cannot %s the share request between C and A (404) and it stays pending", async (decision) => {
    expectNotFound(await call("POST", `/share-requests/${shareRequestId}/${decision}`, { token: B.token }));
    expect(await shareRequestStatus()).toBe("pending");
  });

  test("B cannot counter the share request between C and A (404) and it stays pending with no counter terms", async () => {
    const res = await call("POST", `/share-requests/${shareRequestId}/counter`, {
      token: B.token,
      body: { ends_at: inOneDay(), models: [MODEL] },
    });
    expectNotFound(res);
    await expectShareRequestUntouched();
  });

  test("requester C cannot counter its own request (409 conflict), it stays pending, and C cannot accept it into a share", async () => {
    const res = await call("POST", `/share-requests/${shareRequestId}/counter`, {
      token: C.token,
      body: { ends_at: inOneDay(), models: [MODEL] },
    });
    expectStatus(res, 409);
    expect(errorOf(res).code).toBe("conflict");
    await expectShareRequestUntouched();
    const accept = await call("POST", `/share-requests/${shareRequestId}/accept`, { token: C.token });
    expectStatus(accept, 409);
    expect(errorOf(accept).code).toBe("conflict");
    await expectShareRequestUntouched();
  });

  test("friend B cannot create a share on A's friends-visible provider (404) and no share on it exists", async () => {
    expect((await listItems(B, "/borrow")).map((b) => b.provider.id)).toContain(targetProvider.id);
    const res = await call("POST", "/shares", {
      token: B.token,
      body: {
        provider_id: targetProvider.id,
        grantee: { type: "group", id: await createGroup(B) },
        approval_mode: "auto",
        ends_at: inOneDay(),
        models: [MODEL],
      },
    });
    expectNotFound(res);
    for (const user of [A, B]) {
      expect((await listItems(user, "/shares")).map((s) => s.provider.id)).not.toContain(targetProvider.id);
    }
  });

  test.each(["confirm", "reject"])("B cannot %s A's settlement to C (404) and it stays pending", async (decision) => {
    expectNotFound(await call("POST", `/settlements/${pendingSettlementId}/${decision}`, { token: B.token }));
    expect(await settlementStatus()).toBe("pending");
  });

  test.each(["confirm", "reject"])("proposer A cannot %s its own settlement (403) and it stays pending", async (decision) => {
    expectStatus(await call("POST", `/settlements/${pendingSettlementId}/${decision}`, { token: A.token }), 403);
    expect(await settlementStatus()).toBe("pending");
  });

  test("B marking A's notification ids read is 204 but A's stay unread", async () => {
    expectStatus(await call("POST", "/notifications/read", { token: B.token, body: { ids: aNotificationIds } }), 204);
    const after = await listItems(A, "/notifications");
    for (const id of aNotificationIds) {
      const n = after.find((item) => item.id === id);
      expect(n).toBeDefined();
      expect(n?.read_at ?? null).toBeNull();
    }
  });

  const listCases: [string, () => User, () => string][] = [
    ["/providers", () => A, () => targetProvider.id],
    ["/shares", () => A, () => shareToC.id],
    ["/share-requests?direction=incoming", () => A, () => shareRequestId],
    ["/share-requests?direction=outgoing", () => C, () => shareRequestId],
    ["/settlements", () => A, () => pendingSettlementId],
    ["/notifications", () => A, () => aNotificationIds[0]],
  ];
  test.each(listCases)("B's GET %s never contains another user's object", async (path, owner, id) => {
    expect(await listIds(owner(), path)).toContain(id());
    expect(await listIds(B, path)).not.toContain(id());
  });

  test("B's GET /expenses never contains the A-C settlement expense", async () => {
    const expense = (await listItems(A, "/expenses")).find((e) => e.settlement_id === confirmedSettlementId);
    if (!expense) throw new Error("control: A's /expenses has no expense for the confirmed settlement");
    expect(await listIds(B, "/expenses")).not.toContain(expense.id);
  });
});

describe.skipIf(!BASE)("only the recipient answers a friend request", () => {
  let sender: User, recipient: User, outsider: User;
  let requestId: string;

  beforeAll(async () => {
    [sender, recipient, outsider] = [await registerUser(), await registerUser(), await registerUser()];
    const sent = await call("POST", "/friend-requests", { token: sender.token, body: { handle: recipient.handle } });
    expectStatus(sent, 201);
    requestId = sent.body.id;
  });

  const friendIds = async (user: User) => (await listItems(user, "/friends")).map((f) => f.user.id);

  const answerers: [string, () => User][] = [
    ["the sender", () => sender],
    ["a third user", () => outsider],
  ];
  test.each(answerers)("%s accepting gets 404 and no friendship forms", async (_, answerer) => {
    expectNotFound(await call("POST", `/friend-requests/${requestId}/accept`, { token: answerer().token }));
    for (const user of [sender, recipient, outsider]) expect(await friendIds(user)).toEqual([]);
  });

  test("the recipient can still accept it afterwards", async () => {
    expectStatus(await call("POST", `/friend-requests/${requestId}/accept`, { token: recipient.token }), 200);
    expect(await friendIds(sender)).toEqual([recipient.id]);
  });
});

describe.skipIf(!BASE)("proxy API keys are per user", () => {
  // Neither user owns a provider or holds a share, so /v1 calls cannot reach any upstream.
  let owner: User, intruder: User;
  let key: { id: string; secret: string };

  beforeAll(async () => {
    [owner, intruder] = [await registerUser(), await registerUser()];
    key = await createApiKey(owner);
  });

  test("B cannot DELETE A's API key (404) and A's key still authenticates /v1/models", async () => {
    expectNotFound(await call("DELETE", `/me/api-keys/${key.id}`, { token: intruder.token }));
    expectStatus(await call("GET", "/v1/models", { token: key.secret }), 200);
  });

  test("B's GET /me/api-keys never contains A's key", async () => {
    expect(await listIds(owner, "/me/api-keys")).toContain(key.id);
    expect(await listIds(intruder, "/me/api-keys")).not.toContain(key.id);
  });

  test("GET /me/api-keys never returns a key secret", async () => {
    const res = await call("GET", "/me/api-keys?limit=100", { token: owner.token });
    expectStatus(res, 200);
    expect(res.text).not.toContain(key.secret);
  });
});
