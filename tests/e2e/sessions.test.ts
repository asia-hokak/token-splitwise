import { describe, expect, test } from "bun:test";
import { BASE, type HttpResult, SESSION_COOKIE, type Session, TEST_TIMEOUT_MS, call, must, poll, randomHex, readSSE, url, within } from "./helpers";

const KEY_CAP = 25;
// The contract says "at once"; 5 s absorbs a loaded machine yet still fails a periodic sweep.
const REVOKED_STREAM_END_MS = 5_000;

type Account = { handle: string; password: string; session: Session };

function sessionCookie(res: HttpResult) {
  const raw = res.headers.getSetCookie().find((c) => c.startsWith(`${SESSION_COOKIE}=`));
  if (!raw) return undefined;
  const [pair, ...attrs] = raw.split(";").map((part) => part.trim());
  return { value: pair.slice(SESSION_COOKIE.length + 1), attrs: attrs.map((a) => a.toLowerCase()) };
}

function clearsSessionCookie(res: HttpResult): boolean {
  const cookie = sessionCookie(res);
  if (!cookie) return false;
  const maxAge = cookie.attrs.find((a) => a.startsWith("max-age="))?.slice("max-age=".length);
  const expires = cookie.attrs.find((a) => a.startsWith("expires="))?.slice("expires=".length);
  return cookie.value === "" || (maxAge !== undefined && Number(maxAge) <= 0) || (expires !== undefined && Date.parse(expires) < Date.now());
}

async function register(mode: "bearer" | "cookie" = "bearer"): Promise<Account> {
  const handle = `e2e_${randomHex()}`;
  const password = `pw-${crypto.randomUUID()}`;
  const res = await call("POST", "/auth/register", { body: { handle, display_name: `E2E ${handle}`, password, session_mode: mode } });
  const body = must(res, 201, `register ${handle}`);
  const session = mode === "bearer" ? { bearer: body.token } : { cookie: sessionCookie(res)?.value ?? "" };
  return { handle, password, session };
}

async function login(handle: string, password: string): Promise<HttpResult> {
  return call("POST", "/auth/login", { body: { handle, password, session_mode: "bearer" } });
}

async function newSession(account: Account): Promise<Session> {
  return { bearer: must(await login(account.handle, account.password), 200, `login ${account.handle}`).token };
}

async function meStatus(session: Session): Promise<number> {
  return (await call("GET", "/me", { session })).status;
}

async function createKey(account: Account): Promise<HttpResult> {
  return call("POST", "/me/api-keys", { session: account.session, body: { name: `e2e ${randomHex(3)}` } });
}

async function keyStatus(secret: string): Promise<number> {
  return (await call("GET", "/v1/models", { key: secret })).status;
}

async function openEvents(session: Session) {
  const controller = new AbortController();
  const auth: Record<string, string> = "bearer" in session ? { authorization: `Bearer ${session.bearer}` } : { cookie: `${SESSION_COOKIE}=${session.cookie}` };
  const res = await fetch(url("/events"), { headers: { ...auth, accept: "text/event-stream" }, signal: controller.signal });
  if (res.status !== 200) throw new Error(`GET /events: expected HTTP 200, got ${res.status}: ${(await res.text()).slice(0, 300)}`);
  let ended = false;
  const reading = readSSE(res).finally(() => {
    ended = true;
  });
  return { reading, ended: () => ended, close: () => controller.abort() };
}

type EventStream = Awaited<ReturnType<typeof openEvents>>;

async function expectEnded(stream: EventStream, what: string): Promise<void> {
  expect((await within(stream.reading, REVOKED_STREAM_END_MS, `${what} ending its open stream`)).error).toBeUndefined();
}

describe.skipIf(!BASE)("revoking a session ends its open event streams", () => {
  test(
    "logout",
    async () => {
      const account = await register();
      const stream = await openEvents(account.session);
      try {
        expect((await call("POST", "/auth/logout", { session: account.session })).status).toBe(204);
        await expectEnded(stream, "logout");
      } finally {
        stream.close();
      }
    },
    TEST_TIMEOUT_MS,
  );

  test(
    "logout-all, for the caller's and another session",
    async () => {
      const account = await register();
      const streams = await Promise.all([openEvents(account.session), openEvents(await newSession(account))]);
      try {
        expect((await call("POST", "/auth/logout-all", { session: account.session })).status).toBe(204);
        await Promise.all(streams.map((s) => expectEnded(s, "logout-all")));
      } finally {
        for (const s of streams) s.close();
      }
    },
    TEST_TIMEOUT_MS,
  );

  test(
    "a password change, for another session but not the changing one",
    async () => {
      const account = await register();
      const [own, other] = await Promise.all([openEvents(account.session), openEvents(await newSession(account))]);
      try {
        const res = await call("POST", "/me/password", {
          session: account.session,
          body: { current_password: account.password, new_password: `pw-${crypto.randomUUID()}` },
        });
        expect(res.status).toBe(204);
        await Promise.all([expectEnded(other, "a password change"), Bun.sleep(REVOKED_STREAM_END_MS)]);
        expect(own.ended()).toBe(false);
      } finally {
        own.close();
        other.close();
      }
    },
    TEST_TIMEOUT_MS,
  );
});

describe.skipIf(!BASE)("logout-all", () => {
  test(
    "without a body revokes every session of the caller and keeps API keys",
    async () => {
      const account = await register();
      const other = await newSession(account);
      const key = must(await createKey(account), 201, "create key").secret;
      expect((await call("POST", "/auth/logout-all", { session: account.session })).status).toBe(204);
      expect(await meStatus(account.session)).toBe(401);
      expect(await meStatus(other)).toBe(401);
      expect(await keyStatus(key)).toBe(200);
    },
    TEST_TIMEOUT_MS,
  );

  test(
    "with keep_current revokes only the other sessions and keeps API keys",
    async () => {
      const account = await register();
      const other = await newSession(account);
      const key = must(await createKey(account), 201, "create key").secret;
      expect((await call("POST", "/auth/logout-all", { session: account.session, body: { keep_current: true } })).status).toBe(204);
      expect(await meStatus(account.session)).toBe(200);
      expect(await meStatus(other)).toBe(401);
      expect(await keyStatus(key)).toBe(200);
    },
    TEST_TIMEOUT_MS,
  );

  test(
    "from a cookie session clears the cookie",
    async () => {
      const account = await register("cookie");
      const res = await call("POST", "/auth/logout-all", { session: account.session });
      expect(res.status).toBe(204);
      expect(clearsSessionCookie(res)).toBe(true);
      expect(await meStatus(account.session)).toBe(401);
    },
    TEST_TIMEOUT_MS,
  );

  test(
    "from a cookie session with keep_current leaves the cookie alone",
    async () => {
      const account = await register("cookie");
      const res = await call("POST", "/auth/logout-all", { session: account.session, body: { keep_current: true } });
      expect(res.status).toBe(204);
      expect(clearsSessionCookie(res)).toBe(false);
      expect(await meStatus(account.session)).toBe(200);
    },
    TEST_TIMEOUT_MS,
  );

  test(
    "with an unknown body field is 400 and revokes nothing",
    async () => {
      const account = await register();
      const res = await call("POST", "/auth/logout-all", { session: account.session, body: { keep_current: false, everywhere: true } });
      expect(res.status).toBe(400);
      expect(await meStatus(account.session)).toBe(200);
    },
    TEST_TIMEOUT_MS,
  );

  test(
    "without credentials is 401",
    async () => {
      expect((await call("POST", "/auth/logout-all")).status).toBe(401);
    },
    TEST_TIMEOUT_MS,
  );
});

describe.skipIf(!BASE)("password change", () => {
  test(
    "replaces the password, keeps the current session and revokes the others",
    async () => {
      const account = await register();
      const other = await newSession(account);
      const newPassword = `pw-${crypto.randomUUID()}`;
      const res = await call("POST", "/me/password", {
        session: account.session,
        body: { current_password: account.password, new_password: newPassword },
      });
      expect(res.status).toBe(204);
      expect(await meStatus(account.session)).toBe(200);
      expect(await meStatus(other)).toBe(401);
      expect((await login(account.handle, account.password)).status).toBe(401);
      expect((await login(account.handle, newPassword)).status).toBe(200);
    },
    TEST_TIMEOUT_MS,
  );

  test(
    "with a wrong current_password is 400 validation_failed naming current_password",
    async () => {
      const account = await register();
      const res = await call("POST", "/me/password", {
        session: account.session,
        body: { current_password: `wrong-${crypto.randomUUID()}`, new_password: `pw-${crypto.randomUUID()}` },
      });
      expect(res.status).toBe(400);
      expect(res.body?.error?.code).toBe("validation_failed");
      expect(res.body?.error?.fields?.current_password).toBeString();
    },
    TEST_TIMEOUT_MS,
  );

  test(
    "notifies the user with password_changed, without a subject, after a successful change and not after a failed one",
    async () => {
      const account = await register();
      const change = (current: string) =>
        call("POST", "/me/password", { session: account.session, body: { current_password: current, new_password: `pw-${crypto.randomUUID()}` } });
      expect((await change(`wrong-${crypto.randomUUID()}`)).status).toBe(400);
      expect((await change(account.password)).status).toBe(204);
      const notified = await poll(
        "a notification",
        async () => must(await call("GET", "/notifications?limit=100", { session: account.session }), 200, "list notifications").items,
        (items) => items.length > 0,
      );
      expect(notified.map((n) => [n.kind, n.subject])).toEqual([["password_changed", undefined]]);
    },
    TEST_TIMEOUT_MS,
  );

  test(
    "with a new_password under 12 characters is 400",
    async () => {
      const account = await register();
      const res = await call("POST", "/me/password", {
        session: account.session,
        body: { current_password: account.password, new_password: randomHex(6).slice(0, 11) },
      });
      expect(res.status).toBe(400);
    },
    TEST_TIMEOUT_MS,
  );
});

describe.skipIf(!BASE)("API key cap", () => {
  test(
    `the ${KEY_CAP + 1}th active API key is 409 conflict until one is revoked`,
    async () => {
      const account = await register();
      const ids: string[] = [];
      for (let i = 0; i < KEY_CAP; i++) ids.push(must(await createKey(account), 201, `create key ${i + 1}`).id);
      const over = await createKey(account);
      expect(over.status).toBe(409);
      expect(over.body?.error?.code).toBe("conflict");
      expect((await call("DELETE", `/me/api-keys/${ids[0]}`, { session: account.session })).status).toBe(204);
      expect((await createKey(account)).status).toBe(201);
      expect((await createKey(account)).status).toBe(409);
    },
    TEST_TIMEOUT_MS,
  );
});
