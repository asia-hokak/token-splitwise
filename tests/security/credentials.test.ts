import { beforeAll, describe, expect, test } from "bun:test";
import {
  BASE,
  befriend,
  call,
  createShare,
  expectStatus,
  inOneDay,
  MODEL,
  rand,
  registerUser,
  syntheticCredential,
  wholeResponse,
  type Res,
  type User,
} from "./helpers";

describe.skipIf(!BASE)("provider credentials are never disclosed", () => {
  let A: User, C: User;
  let providerId: string;
  let shareId: string;
  let created: Res;
  const issued: string[] = [];

  function expectNoCredential(res: Res): void {
    const all = wholeResponse(res);
    for (const credential of issued) expect(all).not.toContain(credential);
  }

  beforeAll(async () => {
    [A, C] = [await registerUser(), await registerUser()];
    await befriend(A, C);
    issued.push(syntheticCredential());
    created = await call("POST", "/providers", {
      token: A.token,
      body: { kind: "openai", display_name: `sec ${rand()}`, credential: issued[0], models: [MODEL], visibility: "friends" },
    });
    expectStatus(created, 201);
    providerId = created.body.id;
    shareId = (await createShare(A, providerId, { type: "user", id: C.id })).id;
  });

  test("create response omits the credential and reports credential_set", async () => {
    expectNoCredential(created);
    expect(created.body.credential_set).toBe(true);
  });

  test("GET /providers/{id} omits the credential and reports credential_set", async () => {
    const res = await call("GET", `/providers/${providerId}`, { token: A.token });
    expectStatus(res, 200);
    expectNoCredential(res);
    expect(res.body.credential_set).toBe(true);
  });

  test("GET /providers omits the credential", async () => {
    const res = await call("GET", "/providers?limit=100", { token: A.token });
    expectStatus(res, 200);
    expect(res.body.items.map((p: { id: string }) => p.id)).toContain(providerId);
    expectNoCredential(res);
  });

  test("PATCH display_name response omits the credential", async () => {
    const res = await call("PATCH", `/providers/${providerId}`, { token: A.token, body: { display_name: `sec ${rand()}` } });
    expectStatus(res, 200);
    expectNoCredential(res);
  });

  test("credential rotation via PATCH discloses neither the old nor the new credential", async () => {
    issued.push(syntheticCredential());
    const res = await call("PATCH", `/providers/${providerId}`, { token: A.token, body: { credential: issued[1] } });
    expectStatus(res, 200);
    expectNoCredential(res);
    expect(res.body.credential_set).toBe(true);
    const after = await call("GET", `/providers/${providerId}`, { token: A.token });
    expectStatus(after, 200);
    expectNoCredential(after);
  });

  test("lender's GET /shares omits the credential", async () => {
    const res = await call("GET", "/shares?limit=100", { token: A.token });
    expectStatus(res, 200);
    expect(res.body.items.map((s: { id: string }) => s.id)).toContain(shareId);
    expectNoCredential(res);
  });

  test("grantee's GET /shares/{id} omits the credential", async () => {
    const res = await call("GET", `/shares/${shareId}`, { token: C.token });
    expectStatus(res, 200);
    expectNoCredential(res);
  });

  test("grantee's GET /borrow omits the credential", async () => {
    const res = await call("GET", "/borrow?limit=100", { token: C.token });
    expectStatus(res, 200);
    expect(res.body.items.map((b: { provider: { id: string } }) => b.provider.id)).toContain(providerId);
    expectNoCredential(res);
  });

  test.each([
    ["an unknown field", { sec_unknown: true }],
    ["an empty models list", { models: [] }],
    ["an unknown kind", { kind: "sec_kind" }],
  ])("a rejected create with %s does not echo the credential", async (_label, invalid) => {
    const credential = syntheticCredential();
    issued.push(credential);
    const res = await call("POST", "/providers", {
      token: A.token,
      body: { kind: "openai", display_name: `sec ${rand()}`, credential, models: [MODEL], visibility: "private", ...invalid },
    });
    expectStatus(res, 400);
    expectNoCredential(res);
  });
});

describe.skipIf(!BASE)("a ChatGPT account id is never disclosed", () => {
  test("create, get, list and a renewing PATCH omit the account id", async () => {
    const owner = await registerUser();
    const accountIds = [syntheticCredential(), syntheticCredential()];
    const created = await call("POST", "/providers", {
      token: owner.token,
      body: {
        kind: "chatgpt_codex",
        display_name: `sec ${rand()}`,
        credential: syntheticCredential(),
        credential_type: "oauth",
        credential_expires_at: inOneDay(),
        credential_account_id: accountIds[0],
        models: [MODEL],
        visibility: "private",
        subscription: true,
      },
    });
    expectStatus(created, 201);
    const id = created.body.id;
    const responses = [
      created,
      await call("GET", `/providers/${id}`, { token: owner.token }),
      await call("GET", "/providers?limit=100", { token: owner.token }),
      await call("PATCH", `/providers/${id}`, {
        token: owner.token,
        body: { credential: syntheticCredential(), credential_expires_at: inOneDay(), credential_account_id: accountIds[1] },
      }),
    ];
    for (const res of responses) {
      expectStatus(res, 200, 201);
      const all = wholeResponse(res);
      for (const accountId of accountIds) expect(all).not.toContain(accountId);
      expect(all).not.toContain("credential_account_id");
    }
  });
});
