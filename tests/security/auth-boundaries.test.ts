import { beforeAll, describe, expect, test } from "bun:test";
import { BASE, call, createApiKey, errorOf, expectStatus, rand, registerUser, type User } from "./helpers";

const UNKNOWN = "sec_unknown_id";

// Bodies are `{}`: authentication must come before validation.
const MANAGEMENT: [string, string][] = [
  ["POST", "/auth/logout"],
  ["GET", "/me"],
  ["GET", "/me/api-keys"],
  ["POST", "/me/api-keys"],
  ["DELETE", `/me/api-keys/${UNKNOWN}`],
  ["GET", "/friends"],
  ["DELETE", `/friends/${UNKNOWN}`],
  ["GET", "/friend-requests"],
  ["POST", "/friend-requests"],
  ["POST", `/friend-requests/${UNKNOWN}/accept`],
  ["GET", "/groups"],
  ["POST", "/groups"],
  ["GET", `/groups/${UNKNOWN}`],
  ["PATCH", `/groups/${UNKNOWN}`],
  ["GET", `/groups/${UNKNOWN}/members`],
  ["POST", `/groups/${UNKNOWN}/members`],
  ["DELETE", `/groups/${UNKNOWN}/members/${UNKNOWN}`],
  ["GET", "/providers"],
  ["POST", "/providers"],
  ["GET", `/providers/${UNKNOWN}`],
  ["PATCH", `/providers/${UNKNOWN}`],
  ["DELETE", `/providers/${UNKNOWN}`],
  ["GET", "/shares"],
  ["POST", "/shares"],
  ["GET", `/shares/${UNKNOWN}`],
  ["PATCH", `/shares/${UNKNOWN}`],
  ["POST", `/shares/${UNKNOWN}/revoke`],
  ["GET", "/borrow"],
  ["GET", "/share-requests"],
  ["POST", "/share-requests"],
  ["POST", `/share-requests/${UNKNOWN}/accept`],
  ["POST", `/share-requests/${UNKNOWN}/decline`],
  ["POST", `/share-requests/${UNKNOWN}/counter`],
  ["GET", "/usage"],
  ["GET", "/balances"],
  ["GET", "/expenses"],
  ["GET", "/settlements"],
  ["POST", "/settlements"],
  ["POST", `/settlements/${UNKNOWN}/confirm`],
  ["GET", "/notifications"],
  ["POST", "/notifications/read"],
  ["GET", "/events"],
];

const withBody = (method: string) => (method === "POST" || method === "PATCH" ? { body: {} } : {});

describe.skipIf(!BASE)("unauthenticated management requests", () => {
  test.each(MANAGEMENT)("%s %s without credentials is 401", async (method, path) => {
    expectStatus(await call(method, path, withBody(method)), 401);
  });

  test("a made-up bearer token is 401 on /me", async () => {
    expectStatus(await call("GET", "/me", { token: `not-a-session-${rand()}` }), 401);
  });
});

describe.skipIf(!BASE)("session and proxy credentials are not interchangeable", () => {
  let user: User;
  let key: { id: string; secret: string };

  beforeAll(async () => {
    // Owns no provider and holds no share, so /v1 calls cannot reach any upstream.
    user = await registerUser();
    key = await createApiKey(user);
  });

  test("a session bearer token is 401 on GET /v1/models", async () => {
    expectStatus(await call("GET", "/v1/models", { token: user.token }), 401);
  });

  test("a session bearer token is 401 on POST /v1/chat/completions", async () => {
    const res = await call("POST", "/v1/chat/completions", {
      token: user.token,
      body: { model: `${UNKNOWN}/sec-model`, messages: [{ role: "user", content: "synthetic" }] },
    });
    expectStatus(res, 401);
  });

  test("the proxy key itself authenticates GET /v1/models (control)", async () => {
    expectStatus(await call("GET", "/v1/models", { token: key.secret }), 200);
  });

  test.each([
    ["GET", "/me"],
    ["GET", "/providers"],
    ["GET", "/me/api-keys"],
    ["POST", "/me/api-keys"],
    ["POST", "/groups"],
    ["GET", "/notifications"],
    ["GET", "/events"],
  ])("a tsk_ proxy key is 401 on %s %s", async (method, path) => {
    const body = method === "POST" ? { body: { name: `sec ${rand()}` } } : {};
    expectStatus(await call(method, path, { token: key.secret, ...body }), 401);
  });

  test("a revoked proxy key is 401 on GET /v1/models", async () => {
    const doomed = await createApiKey(user);
    expectStatus(await call("GET", "/v1/models", { token: doomed.secret }), 200);
    expectStatus(await call("DELETE", `/me/api-keys/${doomed.id}`, { token: user.token }), 204);
    expectStatus(await call("GET", "/v1/models", { token: doomed.secret }), 401);
  });

  test("a bearer token is 401 after logout", async () => {
    const login = await call("POST", "/auth/login", {
      body: { handle: user.handle, password: user.password, session_mode: "bearer" },
    });
    expectStatus(login, 200);
    const second: string = login.body.token;
    expectStatus(await call("GET", "/me", { token: second }), 200);
    expectStatus(await call("POST", "/auth/logout", { token: second }), 204);
    expectStatus(await call("GET", "/me", { token: second }), 401);
  });
});

describe.skipIf(!BASE)("login and registration responses leak nothing", () => {
  let user: User;

  beforeAll(async () => {
    user = await registerUser();
  });

  test("wrong password and unknown handle give the same 401 code and message", async () => {
    const wrongPassword = await call("POST", "/auth/login", {
      body: { handle: user.handle, password: `wrong-${crypto.randomUUID()}`, session_mode: "bearer" },
    });
    const unknownHandle = await call("POST", "/auth/login", {
      body: { handle: `sec_${rand()}`, password: `wrong-${crypto.randomUUID()}`, session_mode: "bearer" },
    });
    expectStatus(wrongPassword, 401);
    expectStatus(unknownHandle, 401);
    expect(typeof errorOf(wrongPassword).code).toBe("string");
    expect(errorOf(unknownHandle)).toEqual(errorOf(wrongPassword));
  });

  test("register and login responses never echo the password", async () => {
    const handle = `sec_${rand()}`;
    const password = `pw-${crypto.randomUUID()}`;
    const reg = await call("POST", "/auth/register", {
      body: { handle, display_name: handle, password, session_mode: "bearer" },
    });
    expectStatus(reg, 201);
    const login = await call("POST", "/auth/login", { body: { handle, password, session_mode: "bearer" } });
    expectStatus(login, 200);
    expect(reg.text).not.toContain(password);
    expect(login.text).not.toContain(password);
  });
});
