import { describe, expect, test } from "bun:test";
import { BASE, type HttpResult, SESSION_COOKIE, type Session, TEST_TIMEOUT_MS, call, must, randomHex } from "./helpers";

function credentials() {
  const handle = `e2e_${randomHex()}`;
  return { handle, display_name: `E2E ${handle}`, password: `pw-${crypto.randomUUID()}` };
}

function sessionCookie(res: HttpResult) {
  const raw = res.headers.getSetCookie().find((c) => c.startsWith(`${SESSION_COOKIE}=`));
  if (!raw) return undefined;
  const [pair, ...attrs] = raw.split(";").map((part) => part.trim());
  return { value: pair.slice(SESSION_COOKIE.length + 1), attrs: attrs.map((a) => a.toLowerCase()) };
}

async function meStatus(session: Session): Promise<number> {
  return (await call("GET", "/me", { session })).status;
}

describe.skipIf(!BASE)("auth sessions", () => {
  test(
    "register in bearer mode returns a token and sets no cookie",
    async () => {
      const body = credentials();
      const res = await call("POST", "/auth/register", { body: { ...body, session_mode: "bearer" } });
      const session = must(res, 201, "register bearer");
      expect(typeof session.token).toBe("string");
      expect(session.token.length).toBeGreaterThan(0);
      expect(session.user.handle).toBe(body.handle);
      expect(res.headers.getSetCookie()).toEqual([]);
      const me = must(await call("GET", "/me", { session: { bearer: session.token } }), 200, "GET /me");
      expect(me.id).toBe(session.user.id);
    },
    TEST_TIMEOUT_MS,
  );

  test(
    "register in cookie mode sets an HttpOnly Secure SameSite=Strict cookie and omits the token",
    async () => {
      const res = await call("POST", "/auth/register", { body: { ...credentials(), session_mode: "cookie" } });
      const session = must(res, 201, "register cookie");
      const cookie = sessionCookie(res);
      expect(cookie?.value).toBeTruthy();
      expect(cookie?.attrs).toContain("httponly");
      expect(cookie?.attrs).toContain("secure");
      expect(cookie?.attrs).toContain("samesite=strict");
      expect(session.token).toBeUndefined();
      expect(res.text).not.toContain(cookie?.value);
      const me = must(await call("GET", "/me", { session: { cookie: cookie?.value ?? "" } }), 200, "GET /me");
      expect(me.id).toBe(session.user.id);
    },
    TEST_TIMEOUT_MS,
  );

  test(
    "register without session_mode defaults to cookie mode",
    async () => {
      const res = await call("POST", "/auth/register", { body: credentials() });
      const session = must(res, 201, "register default");
      expect(sessionCookie(res)?.value).toBeTruthy();
      expect(session.token).toBeUndefined();
    },
    TEST_TIMEOUT_MS,
  );

  test(
    "login in bearer mode returns a token that authenticates GET /me",
    async () => {
      const body = credentials();
      must(await call("POST", "/auth/register", { body: { ...body, session_mode: "bearer" } }), 201, "register");
      const res = await call("POST", "/auth/login", { body: { handle: body.handle, password: body.password, session_mode: "bearer" } });
      const session = must(res, 200, "login bearer");
      expect(res.headers.getSetCookie()).toEqual([]);
      const me = must(await call("GET", "/me", { session: { bearer: session.token } }), 200, "GET /me");
      expect(me.handle).toBe(body.handle);
    },
    TEST_TIMEOUT_MS,
  );

  test(
    "login in cookie mode returns a cookie that authenticates GET /me",
    async () => {
      const body = credentials();
      must(await call("POST", "/auth/register", { body: { ...body, session_mode: "bearer" } }), 201, "register");
      const res = await call("POST", "/auth/login", { body: { handle: body.handle, password: body.password, session_mode: "cookie" } });
      const session = must(res, 200, "login cookie");
      const cookie = sessionCookie(res);
      expect(cookie?.attrs).toContain("httponly");
      expect(session.token).toBeUndefined();
      const me = must(await call("GET", "/me", { session: { cookie: cookie?.value ?? "" } }), 200, "GET /me");
      expect(me.handle).toBe(body.handle);
    },
    TEST_TIMEOUT_MS,
  );

  test(
    "a cookie session with the allowed Origin can change state",
    async () => {
      const res = await call("POST", "/auth/register", { body: { ...credentials(), session_mode: "cookie" } });
      must(res, 201, "register cookie");
      const session = { cookie: sessionCookie(res)?.value ?? "" };
      // call() adds the allow-listed Origin.
      const key = must(await call("POST", "/me/api-keys", { session, body: { name: "e2e" } }), 201, "create key with cookie");
      expect(key.secret.startsWith("tsk_")).toBe(true);
    },
    TEST_TIMEOUT_MS,
  );

  test(
    "logout revokes a bearer session",
    async () => {
      const res = await call("POST", "/auth/register", { body: { ...credentials(), session_mode: "bearer" } });
      const session = { bearer: must(res, 201, "register").token };
      expect(await meStatus(session)).toBe(200);
      expect((await call("POST", "/auth/logout", { session })).status).toBe(204);
      expect(await meStatus(session)).toBe(401);
    },
    TEST_TIMEOUT_MS,
  );

  test(
    "logout clears the cookie and revokes the cookie session server-side",
    async () => {
      const res = await call("POST", "/auth/register", { body: { ...credentials(), session_mode: "cookie" } });
      must(res, 201, "register");
      const session = { cookie: sessionCookie(res)?.value ?? "" };
      expect(await meStatus(session)).toBe(200);
      const logout = await call("POST", "/auth/logout", { session });
      expect(logout.status).toBe(204);
      const cleared = sessionCookie(logout);
      const expires = cleared?.attrs.find((a) => a.startsWith("expires="))?.slice("expires=".length);
      const maxAge = cleared?.attrs.find((a) => a.startsWith("max-age="))?.slice("max-age=".length);
      const isCleared =
        cleared !== undefined &&
        (cleared.value === "" || (maxAge !== undefined && Number(maxAge) <= 0) || (expires !== undefined && Date.parse(expires) < Date.now()));
      expect(isCleared).toBe(true);
      // Must be dead server-side even if a client ignores the clearing header.
      expect(await meStatus(session)).toBe(401);
    },
    TEST_TIMEOUT_MS,
  );
});
