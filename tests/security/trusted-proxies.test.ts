import { describe, expect, test } from "bun:test";
import { BASE, call, expectStatus, registerUser, type Res, type User } from "./helpers";

// Set by tests/scripts/e2e-env.sh --trusted-proxies; the gate runs this file with and without it, loopback trusted.
const TRUSTED = process.env.TS_E2E_TRUSTED_PROXIES;
const MAX_ATTEMPTS = 50;
const [CLIENT_A, CLIENT_B, LEFT_SPOOF] = ["203.0.113.10", "203.0.113.20", "198.51.100.1"];

function failedLogin(handle: string, forwardedFor?: string): Promise<Res> {
  return call("POST", "/auth/login", {
    headers: forwardedFor === undefined ? {} : { "x-forwarded-for": forwardedFor },
    body: { handle, password: `wrong-${crypto.randomUUID()}`, session_mode: "bearer" },
  });
}

function expectRateLimited(res: Res): void {
  expectStatus(res, 429);
  expect(res.body?.error?.code).toBe("rate_limited");
  expect(res.headers.get("retry-after") ?? "").toMatch(/^[1-9][0-9]*$/);
}

async function exhaustLogin(handle: string, forwardedFor: (attempt: number) => string): Promise<void> {
  for (let attempt = 1; attempt <= MAX_ATTEMPTS; attempt++) {
    const res = await failedLogin(handle, forwardedFor(attempt));
    if (res.status === 429) return expectRateLimited(res);
    expectStatus(res, 401);
  }
  throw new Error(`no 429 after ${MAX_ATTEMPTS} failed logins for one handle`);
}

describe.skipIf(!BASE || TRUSTED !== undefined)("X-Forwarded-For with TS_TRUSTED_PROXIES empty", () => {
  test("failed logins with a different X-Forwarded-For each share the connection's bucket and reach 429", async () => {
    const user = await registerUser();
    await exhaustLogin(user.handle, (attempt) => `203.0.113.${attempt}`);
    expectRateLimited(await failedLogin(user.handle));
  });
});

describe.skipIf(!BASE || TRUSTED === undefined)(`X-Forwarded-For from a trusted proxy (TS_TRUSTED_PROXIES=${TRUSTED})`, () => {
  let pending: Promise<User> | undefined;
  const exhausted = () =>
    (pending ??= registerUser().then(async (user) => {
      await exhaustLogin(user.handle, () => CLIENT_A);
      return user;
    }));

  test("each forwarded client has its own bucket: another client is not limited by one that reached 429", async () => {
    const user = await exhausted();
    expectStatus(await failedLogin(user.handle, CLIENT_B), 401);
  });

  test("the rightmost hop not in TS_TRUSTED_PROXIES is the client", async () => {
    const user = await exhausted();
    expectRateLimited(await failedLogin(user.handle, `${LEFT_SPOOF}, ${CLIENT_A}`));
    expectRateLimited(await failedLogin(user.handle, `${CLIENT_A}, 127.0.0.1`));
    expectStatus(await failedLogin(user.handle, `${CLIENT_A}, ${CLIENT_B}`), 401);
  });
});
