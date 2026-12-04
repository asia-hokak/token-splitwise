import { beforeAll, describe, expect, test } from "bun:test";
import {
  BASE,
  call,
  expectStatus,
  listIds,
  MODEL,
  rand,
  registerUser,
  type Res,
  syntheticCredential,
  type User,
} from "./helpers";

// Opt-in and run last: every suite logs in from 127.0.0.1, so a per-IP limit would poison them.
const ENABLED = Boolean(BASE) && process.env.TS_E2E_RATE_LIMIT === "1";
if (BASE && !ENABLED) {
  console.warn(
    "tests/security/rate-limit skipped: set TS_E2E_RATE_LIMIT=1 to run it as a separate final invocation " +
      "(a per-IP login limit would poison other suites sharing the server)",
  );
}

const MAX_ATTEMPTS = 50;

const failLogin = (user: User) =>
  call("POST", "/auth/login", { body: { handle: user.handle, password: `wrong-${crypto.randomUUID()}`, session_mode: "bearer" } });

const failPasswordChange = (user: User) =>
  call("POST", "/me/password", {
    token: user.token,
    body: { current_password: `wrong-${crypto.randomUUID()}`, new_password: `new-pw-${crypto.randomUUID()}` },
  });

function expectRateLimited(res: Res): void {
  expectStatus(res, 429);
  expect(res.body?.error?.code).toBe("rate_limited");
  expect(res.headers.get("retry-after") ?? "").toMatch(/^[1-9][0-9]*$/);
}

function expectWrongCurrentPassword(res: Res): void {
  expectStatus(res, 400);
  expect(res.body?.error?.code).toBe("validation_failed");
  expect(res.body?.error?.fields).toHaveProperty("current_password");
}

describe.skipIf(!ENABLED)("login rate limiting", () => {
  test(`repeated failed logins reach 429 rate_limited with an integer Retry-After within ${MAX_ATTEMPTS} attempts`, async () => {
    const user = await registerUser();
    for (let attempt = 1; attempt <= MAX_ATTEMPTS; attempt++) {
      const res = await failLogin(user);
      if (res.status === 429) {
        expectRateLimited(res);
        console.log(`tests/security/rate-limit: 429 after ${attempt} failed logins, Retry-After ${res.headers.get("retry-after")}`);
        return;
      }
      expectStatus(res, 401);
    }
    throw new Error(`no 429 after ${MAX_ATTEMPTS} failed logins`);
  });

  test("failed logins and failed password changes for one handle and address drain one bucket, and another handle is unaffected", async () => {
    const calibration = await registerUser();
    let burst = 0;
    for (let res = await failLogin(calibration); res.status !== 429; res = await failLogin(calibration)) {
      expectStatus(res, 401);
      if (++burst >= MAX_ATTEMPTS) throw new Error(`no 429 after ${MAX_ATTEMPTS} failed logins`);
    }

    const user = await registerUser();
    for (let attempt = 0; attempt < burst; attempt++) {
      if (attempt % 2 === 0) expectStatus(await failLogin(user), 401);
      else expectWrongCurrentPassword(await failPasswordChange(user));
    }
    expectRateLimited(await failLogin(user));
    expectRateLimited(await failPasswordChange(user));

    const other = await registerUser();
    expectStatus(await failLogin(other), 401);
    expectWrongCurrentPassword(await failPasswordChange(other));
  });
});

const PROVIDER_CREATES_PER_HOUR = 60;

describe.skipIf(!ENABLED)("provider-create rate limiting", () => {
  const mockPort = process.env.TS_E2E_MOCK_PORT;
  let limited: User;
  let other: User;
  let overLimit: Res;

  const createProvider = (owner: User) =>
    call("POST", "/providers", {
      token: owner.token,
      body: {
        kind: "openai_compatible",
        display_name: `sec limit ${rand()}`,
        base_url: `http://127.0.0.1:${mockPort}/v1`,
        credential: syntheticCredential(),
        models: [MODEL],
        visibility: "private",
      },
    });

  beforeAll(async () => {
    if (!mockPort) throw new Error("TS_E2E_MOCK_PORT is unset; run through tests/scripts/e2e-env.sh");
    limited = await registerUser();
    other = await registerUser();
    for (let n = 1; n <= PROVIDER_CREATES_PER_HOUR; n++) expectStatus(await createProvider(limited), 201);
    overLimit = await createProvider(limited);
  });

  test(`create ${PROVIDER_CREATES_PER_HOUR + 1} in an hour is 429 rate_limited with Retry-After 60`, () => {
    expectStatus(overLimit, 429);
    expect(overLimit.body?.error?.code).toBe("rate_limited");
    expect(overLimit.headers.get("retry-after")).toBe("60");
  });

  test("the refused create registers no provider", async () => {
    expect(await listIds(limited, "/providers")).toHaveLength(PROVIDER_CREATES_PER_HOUR);
  });

  test("the limit is per user: another user can still create", async () => {
    expectStatus(await createProvider(other), 201);
  });
});
