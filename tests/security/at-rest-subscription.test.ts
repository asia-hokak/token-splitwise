import { describe, expect, test } from "bun:test";
import { BASE, MODEL, call, expectStatus, registerUser } from "./helpers";

// Kept apart from at-rest.test.ts, which chats: this file creates a chatgpt_codex provider and
// must never send chat, so it imports no helper that does.
const DB_CONTAINER = process.env.TS_E2E_DB_CONTAINER;

function readDump(): string {
  if (!/^ts-test-[a-z0-9-]+$/.test(DB_CONTAINER ?? "")) throw new Error(`not a harness container: ${DB_CONTAINER}`);
  const out = Bun.spawnSync(
    ["timeout", "60", "docker", "exec", DB_CONTAINER!, "pg_dump", "-U", "ts", "-d", "ts", "--data-only", "--large-objects"],
    { stdout: "pipe", stderr: "pipe" },
  );
  if (out.exitCode !== 0) throw new Error(`pg_dump exited ${out.exitCode}: ${out.stderr.toString().slice(0, 500)}`);
  return out.stdout.toString();
}

describe.skipIf(!BASE || !DB_CONTAINER)("subscription credentials at rest", () => {
  test("the database holds no ChatGPT account id or sign-in token in the clear", async () => {
    const owner = await registerUser();
    const token = `mock-cred-${crypto.randomUUID()}`;
    const accountId = `mock-account-${crypto.randomUUID()}`;
    const res = await call("POST", "/providers", {
      token: owner.token,
      body: {
        kind: "chatgpt_codex",
        display_name: "at-rest codex",
        credential: token,
        credential_type: "oauth",
        credential_expires_at: new Date(Date.now() + 3_600_000).toISOString(),
        credential_account_id: accountId,
        models: [MODEL],
        visibility: "private",
        subscription: true,
      },
    });
    expectStatus(res, 201);
    const provider = res.body;

    const dump = readDump().toLowerCase();
    expect(dump).toContain(provider.id);
    const forbidden: Record<string, string> = {};
    for (const [name, value] of Object.entries({ "sign-in token": token, "account id": accountId })) {
      const bytes = Buffer.from(value);
      forbidden[name] = value;
      forbidden[`${name} as base64`] = bytes.toString("base64").replace(/=+$/, "");
      forbidden[`${name} as hex`] = bytes.toString("hex");
    }
    const found = Object.entries(forbidden)
      .filter(([, value]) => dump.includes(value.toLowerCase()))
      .map(([name]) => name);
    expect(found).toEqual([]);
  });
});
