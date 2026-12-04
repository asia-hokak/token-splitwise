import { beforeAll, describe, expect, test } from "bun:test";
import { ALLOWED_ORIGIN, BASE, call, errorOf, expectStatus, rand, registerUser, type Res, SESSION_COOKIE } from "./helpers";

const DISALLOWED_ORIGINS: [string, string][] = [
  ["a foreign Origin", "http://evil.example"],
  ["Origin null", "null"],
  ["an allowed Origin used as a prefix", `${ALLOWED_ORIGIN}.evil.example`],
];

function expectForbidden(res: Res): void {
  expectStatus(res, 403);
  expect(errorOf(res).code).toBe("forbidden");
}

function sessionCookie(res: Res): string | undefined {
  return res.headers.getSetCookie().find((c) => c.trim().toLowerCase().startsWith(`${SESSION_COOKIE.toLowerCase()}=`));
}

function cookieAttributes(setCookie: string): string[] {
  return setCookie.split(";").slice(1).map((a) => a.trim().toLowerCase().replace(/\s*=\s*/, "="));
}

async function registerCookieSession(sessionMode?: "cookie"): Promise<{ res: Res; cookie: string }> {
  const handle = `sec_${rand()}`;
  const body: Record<string, string> = { handle, display_name: handle, password: `pw-${crypto.randomUUID()}` };
  if (sessionMode) body.session_mode = sessionMode;
  const res = await call("POST", "/auth/register", { body });
  expectStatus(res, 201);
  const setCookie = sessionCookie(res);
  if (!setCookie) throw new Error(`cookie-mode register set no ${SESSION_COOKIE} cookie: ${[...res.headers]}`);
  return { res, cookie: setCookie.split(";")[0].trim() };
}

describe.skipIf(!BASE)("session cookie attributes", () => {
  test(`default session mode sets ${SESSION_COOKIE} with HttpOnly, Secure, SameSite=Strict, Path=/ and no Domain`, async () => {
    const { res } = await registerCookieSession();
    const attributes = cookieAttributes(sessionCookie(res) as string);
    expect(attributes).toContain("httponly");
    expect(attributes).toContain("secure");
    expect(attributes).toContain("samesite=strict");
    expect(attributes).toContain("path=/");
    expect(attributes.filter((a) => a.startsWith("domain="))).toEqual([]);
  });
});

describe.skipIf(!BASE)("a cookie named ts_session is not a credential", () => {
  let a: { id: string; token: string };
  let b: { id: string; token: string };

  const liveSession = async () => {
    const { res, cookie } = await registerCookieSession("cookie");
    return { id: res.body.user.id as string, token: cookie.slice(SESSION_COOKIE.length + 1) };
  };

  beforeAll(async () => {
    a = await liveSession();
    b = await liveSession();
  });

  test("GET /me with only ts_session holding a live token is 401", async () => {
    expectStatus(await call("GET", "/me", { headers: { cookie: `ts_session=${a.token}` } }), 401);
  });

  test.each([
    ["old name first", () => `ts_session=${b.token}; ${SESSION_COOKIE}=${a.token}`],
    ["new name first", () => `${SESSION_COOKIE}=${a.token}; ts_session=${b.token}`],
  ])("GET /me with a planted ts_session sibling (%s) is the __Host- cookie's user", async (_label, cookie) => {
    const res = await call("GET", "/me", { headers: { cookie: cookie() } });
    expectStatus(res, 200);
    expect(res.body?.id).toBe(a.id);
  });
});

describe.skipIf(!BASE)("cookie sessions require an allow-listed Origin on state changes", () => {
  let cookie: string;
  const withCookie = (origin?: string) => ({ cookie, ...(origin === undefined ? {} : { origin }) });

  beforeAll(async () => {
    ({ cookie } = await registerCookieSession("cookie"));
  });

  test("a cookie GET without Origin is allowed (control)", async () => {
    expectStatus(await call("GET", "/me", { headers: withCookie() }), 200);
  });

  test.each<[string, string | undefined]>([["no Origin", undefined], ...DISALLOWED_ORIGINS])("POST /me/api-keys with %s is 403 forbidden and creates no key", async (_label, origin) => {
    const name = `sec csrf ${rand()}`;
    expectForbidden(await call("POST", "/me/api-keys", { headers: withCookie(origin), body: { name } }));
    const keys = await call("GET", "/me/api-keys?limit=100", { headers: withCookie() });
    expectStatus(keys, 200);
    expect(keys.body.items.map((k: { name: string }) => k.name)).not.toContain(name);
  });

  test("POST /groups without Origin is 403 forbidden and creates no group", async () => {
    const name = `sec csrf ${rand()}`;
    expectForbidden(await call("POST", "/groups", { headers: withCookie(), body: { name } }));
    const groups = await call("GET", "/groups?limit=100", { headers: withCookie() });
    expectStatus(groups, 200);
    expect(groups.body.items.map((g: { name: string }) => g.name)).not.toContain(name);
  });

  test("DELETE /me/api-keys/{id} with a foreign Origin is 403 forbidden and the key survives", async () => {
    const created = await call("POST", "/me/api-keys", { headers: withCookie(ALLOWED_ORIGIN), body: { name: `sec ${rand()}` } });
    expectStatus(created, 201);
    const del = await call("DELETE", `/me/api-keys/${created.body.id}`, { headers: withCookie("http://evil.example") });
    expectForbidden(del);
    const keys = await call("GET", "/me/api-keys?limit=100", { headers: withCookie() });
    expect(keys.body.items.map((k: { id: string }) => k.id)).toContain(created.body.id);
  });

  const preferences = async () => {
    const res = await call("GET", "/me/preferences", { headers: withCookie() });
    expectStatus(res, 200);
    return res.body;
  };

  test("PUT /me/preferences with the allowed Origin is 200 and saved (control)", async () => {
    const body = { theme: "nord", mode: "light" };
    expectStatus(await call("PUT", "/me/preferences", { headers: withCookie(ALLOWED_ORIGIN), body }), 200);
    expect(await preferences()).toMatchObject(body);
  });

  test.each<[string, string | undefined]>([["no Origin", undefined], ...DISALLOWED_ORIGINS])("PUT /me/preferences with %s is 403 forbidden and changes nothing", async (_label, origin) => {
    const before = await preferences();
    expectForbidden(await call("PUT", "/me/preferences", { headers: withCookie(origin), body: { theme: `sec-${rand()}`, mode: "dark" } }));
    expect(await preferences()).toEqual(before);
  });

  test("the session cookie is 401 on GET /v1/models", async () => {
    expectStatus(await call("GET", "/v1/models", { headers: withCookie(ALLOWED_ORIGIN) }), 401);
  });
});

describe.skipIf(!BASE)("public endpoints refuse a disallowed Origin; bearer requests are not checked", () => {
  const newAccount = () => {
    const handle = `sec_${rand()}`;
    return { handle, display_name: handle, password: `pw-${crypto.randomUUID()}`, session_mode: "bearer" };
  };

  test.each(DISALLOWED_ORIGINS)("POST /auth/register with %s is 403 forbidden and creates nothing; without Origin the handle then registers", async (_label, origin) => {
    const account = newAccount();
    expectForbidden(await call("POST", "/auth/register", { headers: { origin }, body: account }));
    expectStatus(await call("POST", "/auth/register", { body: account }), 201);
  });

  test.each(DISALLOWED_ORIGINS)("POST /auth/login with %s is 403 forbidden and opens no session; without Origin it logs in", async (_label, origin) => {
    const account = newAccount();
    expectStatus(await call("POST", "/auth/register", { body: account }), 201);
    const login = { handle: account.handle, password: account.password, session_mode: "bearer" };
    const refused = await call("POST", "/auth/login", { headers: { origin }, body: login });
    expectForbidden(refused);
    expect(refused.body?.token).toBeUndefined();
    expectStatus(await call("POST", "/auth/login", { body: login }), 200);
  });

  test("a bearer PUT /me/preferences with a foreign Origin is 200 and saved", async () => {
    const user = await registerUser();
    const body = { theme: `sec-${rand()}`, mode: "dark" };
    expectStatus(await call("PUT", "/me/preferences", { token: user.token, headers: { origin: "http://evil.example" }, body }), 200);
    expect((await call("GET", "/me/preferences", { token: user.token })).body).toMatchObject(body);
  });

  test("a bearer POST /me/api-keys with a foreign Origin is 201 and the key exists", async () => {
    const user = await registerUser();
    const name = `sec bearer ${rand()}`;
    expectStatus(await call("POST", "/me/api-keys", { token: user.token, headers: { origin: "http://evil.example" }, body: { name } }), 201);
    const keys = await call("GET", "/me/api-keys?limit=100", { token: user.token });
    expect(keys.body.items.map((k: { name: string }) => k.name)).toContain(name);
  });
});
