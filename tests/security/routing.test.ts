import { beforeAll, describe, expect, test } from "bun:test";
import {
  BASE,
  callRoot,
  createApiKey,
  expectStatus,
  registerUser,
  RESPONSE_CLASSES,
  sampleResponses,
  SESSION_COOKIE,
  type Res,
  type ResponseClass,
} from "./helpers";

const MARKER = process.env.TS_E2E_DASHBOARD_MARKER;
const NO_DASHBOARD = process.env.TS_E2E_NO_DASHBOARD === "1";
const PERMISSIONS_POLICY = "camera=(), microphone=(), geolocation=(), payment=(), usb=()";
if (BASE && !MARKER) {
  console.warn("tests/security/routing: dashboard deep-link test skipped: TS_E2E_DASHBOARD_MARKER is unset");
}
if (BASE && !NO_DASHBOARD) {
  console.warn("tests/security/routing: no-dashboard tests skipped: TS_E2E_NO_DASHBOARD is not 1 (run e2e-env.sh --no-dashboard)");
}

function expectJsonError(res: Res, status: number): void {
  expectStatus(res, status);
  expect(res.headers.get("content-type") ?? "").toStartWith("application/json");
  expect(res.body?.error?.code).toBeString();
  expect(res.text.toLowerCase()).not.toContain("<html");
  if (MARKER) expect(res.text).not.toContain(MARKER);
}

describe.skipIf(!BASE)("API and dashboard routing", () => {
  let sessionToken: string;
  let proxyKey: string;
  let handle: string;
  let password: string;

  beforeAll(async () => {
    // Owns no provider and holds no share, so /v1 calls cannot reach any upstream.
    const user = await registerUser();
    ({ handle, password } = user);
    sessionToken = user.token;
    proxyKey = (await createApiKey(user)).secret;
  });

  test.each([
    ["GET /api/does-not-exist without auth", "/api/does-not-exist", () => undefined],
    ["GET /api/does-not-exist with a session", "/api/does-not-exist", () => sessionToken],
    ["GET /v1/does-not-exist without auth", "/v1/does-not-exist", () => undefined],
    ["GET /v1/does-not-exist with a proxy key", "/v1/does-not-exist", () => proxyKey],
  ])("%s is a 404 JSON error, not the dashboard", async (_label, path, token) => {
    expectJsonError(await callRoot("GET", path, { token: token() }), 404);
  });

  test("POST /api/does-not-exist is a 404 JSON error, not the dashboard", async () => {
    expectJsonError(await callRoot("POST", "/api/does-not-exist", { body: {} }), 404);
  });

  test("GET /api/borrow without auth is a 401 JSON error, not the dashboard", async () => {
    expectJsonError(await callRoot("GET", "/api/borrow"), 401);
  });

  test("POST /auth/login outside /api does not sign in", async () => {
    const res = await callRoot("POST", "/auth/login", { body: { handle, password, session_mode: "bearer" } });
    expect(res.body?.token).toBeUndefined();
    expect(res.body?.user).toBeUndefined();
    const sessionNames = ["ts_session=", `${SESSION_COOKIE.toLowerCase()}=`];
    const sessionCookies = res.headers.getSetCookie().filter((c) => sessionNames.some((n) => c.trim().toLowerCase().startsWith(n)));
    expect(sessionCookies).toEqual([]);
  });

  test.skipIf(!MARKER)("dashboard deep link GET /borrow serves index.html", async () => {
    const res = await callRoot("GET", "/borrow");
    expectStatus(res, 200);
    expect(res.headers.get("content-type") ?? "").toStartWith("text/html");
    expect(res.text).toContain(MARKER as string);
  });
});

describe.skipIf(!BASE || !NO_DASHBOARD)("routing without a dashboard directory", () => {
  test.each(["/borrow", "/"])("GET %s is a 404, not HTML", async (path) => {
    const res = await callRoot("GET", path);
    expectStatus(res, 404);
    expect(res.headers.get("content-type") ?? "").not.toStartWith("text/html");
    expect(res.text.toLowerCase()).not.toContain("<html");
  });
});

describe.skipIf(!BASE)("security headers", () => {
  let responses: Record<ResponseClass, Res>;

  beforeAll(async () => {
    responses = await sampleResponses();
  });

  test.each(RESPONSE_CLASSES)("%s carries exactly the contract's Permissions-Policy", (name) => {
    expect(responses[name].headers.get("permissions-policy")).toBe(PERMISSIONS_POLICY);
  });
});
