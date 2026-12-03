import { beforeAll, describe, expect, test } from "bun:test";
import { BASE, call, expectStatus, MODEL, rand, registerUser, syntheticCredential, type User } from "./helpers";

const MOCK_PORT = Number(process.env.TS_E2E_MOCK_PORT);

describe.skipIf(!BASE)("SSRF checks on provider base_url", () => {
  let user: User;

  beforeAll(async () => {
    user = await registerUser();
  });

  const create = (extra: Record<string, unknown>) =>
    call("POST", "/providers", {
      token: user.token,
      body: {
        kind: "openai_compatible",
        display_name: `sec ssrf ${rand()}`,
        credential: syntheticCredential(),
        models: [MODEL],
        visibility: "private",
        ...extra,
      },
    });

  function mockPort(): number {
    if (!Number.isInteger(MOCK_PORT) || MOCK_PORT < 1 || MOCK_PORT > 65534) {
      throw new Error(`TS_E2E_MOCK_PORT must be set to the allow-listed mock port (got ${process.env.TS_E2E_MOCK_PORT})`);
    }
    return MOCK_PORT;
  }

  // A public IP literal: no DNS needed, and creation never contacts the upstream.
  test("a public https base_url is accepted (control)", async () => {
    expectStatus(await create({ base_url: "https://1.1.1.1/v1" }), 201);
  });

  test.each([
    "http://example.com/v1",
    "https://127.0.0.1/v1",
    "https://127.1/v1",
    "https://0x7f000001/v1",
    "https://2130706433/v1",
    "https://10.0.0.1/v1",
    "https://172.16.0.1/v1",
    "https://192.168.1.1/v1",
    "https://169.254.169.254/latest",
    "https://[::1]/v1",
    "https://[::ffff:127.0.0.1]/v1",
    "https://[fd00::1]/v1",
    "https://[fe80::1]/v1",
    "https://0.0.0.0/v1",
    "https://localhost/v1",
    "https://localhost./v1",
    "https://example.com@127.0.0.1/v1",
    // Needs public DNS to resolve to 127.0.0.1; 400 either way.
    "https://127.0.0.1.nip.io/v1",
    "file:///etc/passwd",
  ])("base_url %s is 400", async (baseUrl) => {
    expectStatus(await create({ base_url: baseUrl }), 400);
  });

  test("a missing base_url for openai_compatible is 400", async () => {
    expectStatus(await create({}), 400);
  });

  test("base_url cannot be changed through PATCH (400) and stays unchanged", async () => {
    const created = await create({ base_url: "https://1.1.1.1/v1" });
    expectStatus(created, 201);
    const patch = await call("PATCH", `/providers/${created.body.id}`, {
      token: user.token,
      body: { base_url: "https://127.0.0.1/v1" },
    });
    expectStatus(patch, 400);
    const after = await call("GET", `/providers/${created.body.id}`, { token: user.token });
    expectStatus(after, 200);
    expect(after.body.base_url).toBe(created.body.base_url);
  });

  test("the allow-listed http://127.0.0.1:<mock port>/v1 is accepted (control)", async () => {
    expectStatus(await create({ base_url: `http://127.0.0.1:${mockPort()}/v1` }), 201);
  });

  test("the allow-listed host on another port is 400", async () => {
    expectStatus(await create({ base_url: `http://127.0.0.1:${mockPort() + 1}/v1` }), 400);
  });

  test("the allow-listed port under the host spelling localhost is 400", async () => {
    expectStatus(await create({ base_url: `http://localhost:${mockPort()}/v1` }), 400);
  });
});
