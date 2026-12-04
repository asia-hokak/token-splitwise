import { describe, expect, test } from "bun:test";
import {
  BASE,
  PRICED_MODEL,
  TEST_TIMEOUT_MS,
  call,
  friendsPair,
  lend,
  mockUpstream,
  must,
  newUser,
  readSSE,
  resolvedUsageEvent,
  streamedText,
  url,
  usageIds,
  within,
} from "../e2e/helpers";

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

function chatRequest(model: string, prompt: string, stream: boolean) {
  return { model, stream, messages: [{ role: "user", content: prompt }] };
}

describe.skipIf(!BASE || !DB_CONTAINER)("secrets and chat bodies at rest", () => {
  test(
    "the database holds no upstream credential, proxy key secret, prompt or reply in the clear",
    async () => {
      const pair = await friendsPair();
      const lent = await lend(pair, [PRICED_MODEL], { models: [PRICED_MODEL] });
      const model = `${lent.share.id}/${PRICED_MODEL}`;
      const mock = await mockUpstream();
      const markers = {
        "non-stream prompt": `prompt-${crypto.randomUUID()}`,
        "non-stream reply": `reply-${crypto.randomUUID()}`,
        "stream prompt": `prompt-${crypto.randomUUID()}`,
        "stream reply": `reply-${crypto.randomUUID()}`,
      };

      const seen = await usageIds(pair.borrower);
      mock.setScenario(PRICED_MODEL, { content: markers["non-stream reply"] });
      const completion = must(
        await call("POST", "/v1/chat/completions", { key: pair.borrower.key, body: chatRequest(model, markers["non-stream prompt"], false) }),
        200,
        "non-stream completion",
      );
      expect(completion.choices[0].message.content).toBe(markers["non-stream reply"]);
      seen.add((await resolvedUsageEvent(pair.borrower, seen, PRICED_MODEL)).id);

      mock.setScenario(PRICED_MODEL, { content: markers["stream reply"] });
      const res = await fetch(url("/v1/chat/completions"), {
        method: "POST",
        headers: { authorization: `Bearer ${pair.borrower.key}`, "content-type": "application/json", accept: "text/event-stream" },
        body: JSON.stringify(chatRequest(model, markers["stream prompt"], true)),
        signal: AbortSignal.timeout(15_000),
      });
      expect(res.status).toBe(200);
      const stream = await within(readSSE(res), 15_000, "the stream to end");
      expect(stream.done).toBe(true);
      expect(streamedText(stream)).toBe(markers["stream reply"]);
      await resolvedUsageEvent(pair.borrower, seen, PRICED_MODEL);

      const dump = readDump().toLowerCase();
      const stored = [lent.provider.id, pair.borrower.handle];
      expect(stored.filter((value) => !dump.includes(value.toLowerCase()))).toEqual([]);

      const credential = Buffer.from(lent.credential);
      const secret = pair.borrower.key;
      expect(secret.startsWith("tsk_")).toBe(true);
      const forbidden: Record<string, string> = {
        ...markers,
        credential: lent.credential,
        "credential as base64": credential.toString("base64").replace(/=+$/, ""),
        "credential as hex": credential.toString("hex"),
        "proxy key secret": secret,
        "proxy key secret after tsk_": secret.slice("tsk_".length),
      };
      const found = Object.entries(forbidden)
        .filter(([, value]) => dump.includes(value.toLowerCase()))
        .map(([name]) => name);
      expect(found).toEqual([]);
    },
    TEST_TIMEOUT_MS,
  );

  test(
    "the database holds no ChatGPT account id or sign-in token in the clear",
    async () => {
      const owner = await newUser();
      const token = `mock-cred-${crypto.randomUUID()}`;
      const accountId = `mock-account-${crypto.randomUUID()}`;
      const provider = must(
        await call("POST", "/providers", {
          session: owner.session,
          body: {
            kind: "chatgpt_codex",
            display_name: "at-rest codex",
            credential: token,
            credential_type: "oauth",
            credential_expires_at: new Date(Date.now() + 3_600_000).toISOString(),
            credential_account_id: accountId,
            models: [PRICED_MODEL],
            visibility: "private",
            subscription: true,
          },
        }),
        201,
        "create codex provider",
      );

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
    },
    TEST_TIMEOUT_MS,
  );
});
