import { describe, expect, test } from "bun:test";
import { BASE, call, expectStatus, registerUser } from "./helpers";

// Opt-in and run last: every suite logs in from 127.0.0.1, so a per-IP limit would poison them.
const ENABLED = Boolean(BASE) && process.env.TS_E2E_RATE_LIMIT === "1";
if (BASE && !ENABLED) {
  console.warn(
    "tests/security/rate-limit skipped: set TS_E2E_RATE_LIMIT=1 to run it as a separate final invocation " +
      "(a per-IP login limit would poison other suites sharing the server)",
  );
}

const MAX_ATTEMPTS = 50;

describe.skipIf(!ENABLED)("login rate limiting", () => {
  test(`repeated failed logins reach 429 rate_limited with an integer Retry-After within ${MAX_ATTEMPTS} attempts`, async () => {
    const user = await registerUser();
    for (let attempt = 1; attempt <= MAX_ATTEMPTS; attempt++) {
      const res = await call("POST", "/auth/login", {
        body: { handle: user.handle, password: `wrong-${crypto.randomUUID()}`, session_mode: "bearer" },
      });
      if (res.status === 429) {
        expect(res.body?.error?.code).toBe("rate_limited");
        const retryAfter = res.headers.get("retry-after") ?? "";
        expect(retryAfter).toMatch(/^[0-9]+$/);
        expect(Number(retryAfter)).toBeGreaterThanOrEqual(1);
        console.log(`tests/security/rate-limit: 429 after ${attempt} failed logins, Retry-After ${retryAfter}`);
        return;
      }
      expectStatus(res, 401);
    }
    throw new Error(`no 429 after ${MAX_ATTEMPTS} failed logins`);
  });
});
