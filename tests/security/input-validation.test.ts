import { beforeAll, describe, expect, test } from "bun:test";
import { toNano } from "@token-splitwise/sdk";
import {
  BASE,
  befriend,
  call,
  createProvider,
  createShare,
  errorOf,
  expectStatus,
  inOneDay,
  MODEL,
  rand,
  registerUser,
  syntheticCredential,
  type User,
} from "./helpers";

type Body = Record<string, unknown>;
type Endpoint = { name: string; path: string; auth: boolean; body: () => Body; unknownField: Body };

const BAD_MONEY: [string, unknown][] = [
  ["10 integer digits", { amount: "1000000000", currency: "USD" }],
  ["a JSON number amount", { amount: 1.5, currency: "USD" }],
  ["10 fractional digits", { amount: "0.0000000001", currency: "USD" }],
  ["a negative amount", { amount: "-1.00", currency: "USD" }],
  ["zero as 0", { amount: "0", currency: "USD" }],
  ["zero as 0.00", { amount: "0.00", currency: "USD" }],
  ["zero as 0.000000000", { amount: "0.000000000", currency: "USD" }],
  ["an exponent", { amount: "1e3", currency: "USD" }],
  ["a leading zero", { amount: "01.00", currency: "USD" }],
  ["currency EUR", { amount: "1.00", currency: "EUR" }],
  ["no currency", { amount: "1.00" }],
  ["an extra field", { amount: "1.00", currency: "USD", sec_extra: "x" }],
  ["a bare string", "1.00"],
];

describe.skipIf(!BASE)("input validation at the boundary", () => {
  let V: User, W: User;
  let vProviderId: string;
  let wProviderId: string;
  let limitedShare: Record<string, any>;

  beforeAll(async () => {
    [V, W] = [await registerUser(), await registerUser()];
    await befriend(V, W);
    vProviderId = (await createProvider(V)).id;
    wProviderId = (await createProvider(W)).id;
    const patchTarget = (await createProvider(V)).id;
    limitedShare = await createShare(V, patchTarget, { type: "user", id: W.id }, { usd_limit: { amount: "10.00", currency: "USD" } });
  });

  const shareBody = (): Body => ({
    provider_id: vProviderId,
    grantee: { type: "user", id: W.id },
    approval_mode: "auto",
    ends_at: inOneDay(),
    models: [MODEL],
  });
  const settlementBody = (): Body => ({ to_user_id: W.id, amount: { amount: "1.00", currency: "USD" } });

  const endpoints: Endpoint[] = [
    {
      name: "register",
      path: "/auth/register",
      auth: false,
      body: () => {
        const handle = `sec_${rand()}`;
        return { handle, display_name: handle, password: `pw-${crypto.randomUUID()}`, session_mode: "bearer" };
      },
      unknownField: { role: "admin" },
    },
    {
      name: "login",
      path: "/auth/login",
      auth: false,
      body: () => ({ handle: V.handle, password: V.password, session_mode: "bearer" }),
      unknownField: { is_admin: true },
    },
    {
      name: "provider create",
      path: "/providers",
      auth: true,
      body: () => ({ kind: "openai", display_name: `sec ${rand()}`, credential: syntheticCredential(), models: [MODEL], visibility: "private" }),
      unknownField: { owner_id: "sec_other_user" },
    },
    { name: "share create", path: "/shares", auth: true, body: shareBody, unknownField: { lender_id: "sec_other_user" } },
    {
      name: "share-request create",
      path: "/share-requests",
      auth: true,
      body: () => ({ provider_id: wProviderId, terms: { ends_at: inOneDay(), models: [MODEL] } }),
      unknownField: { status: "accepted" },
    },
    { name: "settlement create", path: "/settlements", auth: true, body: settlementBody, unknownField: { status: "confirmed" } },
    { name: "group create", path: "/groups", auth: true, body: () => ({ name: `sec ${rand()}` }), unknownField: { owner_id: "sec_other_user" } },
    { name: "api-key create", path: "/me/api-keys", auth: true, body: () => ({ name: `sec ${rand()}` }), unknownField: { scopes: ["admin"] } },
  ];

  const post = (e: Endpoint, body: unknown) => call("POST", e.path, { token: e.auth ? V.token : undefined, body });

  test.each(endpoints.map((e) => [e.name, e] as const))("%s accepts the base body (control)", async (_name, e) => {
    expectStatus(await post(e, e.body()), e.name === "login" ? 200 : 201);
  });

  test.each(endpoints.map((e) => [e.name, e] as const))("%s with an unknown field is 400", async (_name, e) => {
    expectStatus(await post(e, { ...e.body(), ...e.unknownField }), 400);
  });

  test("share-request terms with an unknown field are 400", async () => {
    const res = await call("POST", "/share-requests", {
      token: V.token,
      body: { provider_id: wProviderId, terms: { ends_at: inOneDay(), models: [MODEL], spent: { amount: "0", currency: "USD" } } },
    });
    expectStatus(res, 400);
  });

  test("group create with a __proto__ key is 400", async () => {
    const res = await call("POST", "/groups", {
      token: V.token,
      rawBody: `{"name":"sec ${rand()}","__proto__":{"owner_id":"sec_other_user"}}`,
      headers: { "content-type": "application/json" },
    });
    expectStatus(res, 400);
  });

  test("settlement amount with 9 integer and 9 fractional digits is accepted (control)", async () => {
    const res = await call("POST", "/settlements", {
      token: V.token,
      body: { ...settlementBody(), amount: { amount: "999999999.999999999", currency: "USD" } },
    });
    expectStatus(res, 201);
  });

  test.each(BAD_MONEY)("settlement amount with %s is 400", async (_label, amount) => {
    expectStatus(await call("POST", "/settlements", { token: V.token, body: { ...settlementBody(), amount } }), 400);
  });

  test.each(BAD_MONEY)("share create usd_limit with %s is 400", async (_label, usdLimit) => {
    expectStatus(await call("POST", "/shares", { token: V.token, body: { ...shareBody(), usd_limit: usdLimit } }), 400);
  });

  test("share create returns usd_limit 10.00 in canonical form", () => {
    expect(limitedShare.terms.usd_limit).toEqual({ amount: "10", currency: "USD" });
  });

  test.each(["0", "1000000000"])("share PATCH usd_limit of %p is 400 and the cap is unchanged", async (amount) => {
    const res = await call("PATCH", `/shares/${limitedShare.id}`, { token: V.token, body: { usd_limit: { amount, currency: "USD" } } });
    expectStatus(res, 400);
    const after = await call("GET", `/shares/${limitedShare.id}`, { token: V.token });
    expect(toNano(after.body.terms.usd_limit)).toBe(10_000_000_000n);
  });

  test("share PATCH usd_limit null removes the cap (control)", async () => {
    const res = await call("PATCH", `/shares/${limitedShare.id}`, { token: V.token, body: { usd_limit: null } });
    expectStatus(res, 200);
    expect(res.body.terms.usd_limit ?? null).toBeNull();
  });

  test.each([
    ["truncated JSON", "{"],
    ["an empty body", ""],
    ["JSON null", "null"],
    ["a JSON array", "[]"],
    ["a JSON string", '"x"'],
    ["two concatenated objects", '{"name":"sec a"}{"name":"sec b"}'],
  ])("POST /groups with %s is 400", async (_label, rawBody) => {
    const res = await call("POST", "/groups", { token: V.token, rawBody, headers: { "content-type": "application/json" } });
    expectStatus(res, 400);
  });

  test("POST /groups with valid JSON sent as text/plain is 400", async () => {
    const res = await call("POST", "/groups", {
      token: V.token,
      rawBody: JSON.stringify({ name: `sec ${rand()}` }),
      headers: { "content-type": "text/plain" },
    });
    expectStatus(res, 400);
  });

  test("POST /auth/login with truncated JSON is 400", async () => {
    const res = await call("POST", "/auth/login", { rawBody: '{"handle":', headers: { "content-type": "application/json" } });
    expectStatus(res, 400);
  });

  test("a cursor longer than 256 characters is 400", async () => {
    expectStatus(await call("GET", `/providers?cursor=${"a".repeat(257)}`, { token: V.token }), 400);
  });

  test.each(["0", "101"])("limit=%s is 400", async (limit) => {
    expectStatus(await call("GET", `/providers?limit=${limit}`, { token: V.token }), 400);
  });

  test.each(["../x", "a b", "a".repeat(65)])("GET /events with Last-Event-ID %p is 400 with an Error body", async (id) => {
    const res = await call("GET", "/events", { token: V.token, headers: { "last-event-id": id } });
    expectStatus(res, 400);
    expect(errorOf(res).code).toBeString();
  });

  // The 5xx guard in call() is the main assertion here.
  const badIds = ["a".repeat(65), "has.dot", "%2e%2e%2f%2e%2e", "id%00", "%27%20OR%201%3D1"];
  const idRoutes: [string, (id: string) => string][] = [
    ["GET", (id) => `/providers/${id}`],
    ["GET", (id) => `/shares/${id}`],
    ["GET", (id) => `/groups/${id}`],
    ["POST", (id) => `/settlements/${id}/confirm`],
  ];
  test.each(idRoutes.flatMap(([method, route]) => badIds.map((id) => [method, route(id)] as const)))(
    "%s %s is 400 or 404",
    async (method, path) => {
      const res = await call(method, path, { token: V.token });
      expectStatus(res, 400, 404);
      if (res.status === 404) expect(errorOf(res).code).toBe("not_found");
    },
  );
});
