import { beforeAll, describe, expect, test } from "bun:test";
import { createHash } from "node:crypto";
import { createApiClient } from "../../../src/opencode-plugin/src/config";
import { startKeepFresh } from "../../../src/opencode-plugin/src/keep-fresh";
import { BASE, type User, befriend, call, expectStatus, listItems, rand } from "../../security/helpers";
import { slash } from "./helpers";

// Kept apart from lend.test.ts, which chats: this file creates github_copilot, chatgpt_codex and
// opencode_go providers and must never send chat, so it imports no helper that does
// (tests/guards/no-real-upstream.test.ts). The few tests/e2e/helpers.ts pieces it needs are below.
type Json = any;
type Lender = User & { session: { bearer: string } };
type Pair = { lender: Lender; borrower: Lender };
const TEST_TIMEOUT_MS = 60_000;
const POLL_TIMEOUT_MS = 10_000;

async function newUser(): Promise<Lender> {
  const handle = `e2e_${rand()}`;
  const password = `pw-${crypto.randomUUID()}`;
  const res = await call("POST", "/auth/register", { body: { handle, display_name: `E2E ${handle}`, password, session_mode: "bearer" } });
  expectStatus(res, 201);
  return { id: res.body.user.id, handle, password, token: res.body.token, session: { bearer: res.body.token } };
}

async function friendsPair(): Promise<Pair> {
  const [lender, borrower] = [await newUser(), await newUser()];
  await befriend(borrower, lender);
  return { lender, borrower };
}

const listed = (user: User, path: string): Promise<Json[]> => listItems(user, path);

async function poll<T>(what: string, read: () => T | Promise<T>, done: (v: T) => boolean, timeoutMs = POLL_TIMEOUT_MS): Promise<T> {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    const value = await read();
    if (done(value)) return value;
    if (Date.now() > deadline) throw new Error(`timed out after ${timeoutMs} ms waiting for ${what}; last: ${JSON.stringify(value).slice(0, 1500)}`);
    await Bun.sleep(200);
  }
}

const COMPATIBLE = "@opencode/ai/providers/openai-compatible";
// A JWT shaped like OpenAI's (alg none): the plugin reads only its claims.
const fakeJwt = (claims: object, signature: string) =>
  [{ alg: "none" }, claims].map((part) => Buffer.from(JSON.stringify(part)).toString("base64url")).concat(signature).join(".");
const firstParty = (id: string, name: string, baseURL: string, extra: object = {}) => ({
  id,
  integrationID: id,
  name,
  activation: "auto",
  package: COMPATIBLE,
  settings: { baseURL },
  ...extra,
});
// What the plugin keys a remembered login by: a hash of the server and the session, never the token.
const ownerOf = (user: Lender) => createHash("sha256").update(`${BASE}/api\n${user.session.bearer}`).digest("hex");
const configOf = (user: Lender) => ({ apiBaseUrl: `${BASE}/api`, proxyBaseUrl: `${BASE}/v1`, sessionToken: user.session.bearer, apiKey: undefined });

const chatModel = (providerID: string, id: string, pkg = COMPATIBLE) => ({ id, modelID: id, providerID, type: "chat", name: id, enabled: true, package: pkg });

describe.skipIf(!BASE)("/lend of a subscription sign-in against the server", () => {
  let pair: Pair;
  let borrowerName: string;

  const shares = () => listed(pair.lender, "/shares");

  beforeAll(async () => {
    pair = await friendsPair();
    borrowerName = `E2E ${pair.borrower.handle}`;
  });

  // No chat is sent through these: their upstreams are real subscription hosts.
  test(
    "registers a ChatGPT Codex sign-in and shares it; keep-fresh sends the token OpenCode renewed, and no token is shown",
    async () => {
      const id = crypto.randomUUID();
      const access = fakeJwt({ "https://api.openai.com/auth": { chatgpt_account_id: `claim-${id}` } }, `mock-cred-${id}`);
      const account = `acct-${id}`;
      const refresh = `mock-refresh-${id}`;
      const expires = Math.floor(Date.now() / 1000) * 1000 + 3_600_000;
      const name = `ChatGPT ${id.slice(0, 6)}`;
      const credential = (value: object) => ({
        id: "cred_codex",
        integrationID: "openai",
        label: "ChatGPT",
        active: true,
        value: { type: "oauth", methodID: "chatgpt-browser", refresh, metadata: { accountID: account, email: "lender@example.test" }, ...value },
      });
      const opencode = {
        credentials: [credential({ access, expires })],
        providers: [firstParty("openai", name, "https://chatgpt.com/backend-api/codex", { package: "@opencode/ai/providers/openai/responses" })],
        models: [chatModel("openai", "plugin-lend-codex")],
      };
      const secrets = [access, account, refresh, `claim-${id}`];
      const shows = (text: string) => secrets.filter((secret) => text.includes(secret));

      const run = await slash(
        pair.lender,
        "lend",
        ["Share a provider from OpenCode", name, "Continue", true, borrowerName, "All models", "7 days", "", "Right away", true],
        { opencode },
      );
      expect(run.toasts.map((t) => t.title)).toEqual(["Provider registered", "Shared"]);
      expect(shows(JSON.stringify({ shown: run.shown, toasts: run.toasts }))).toEqual([]);
      const [provider, ...extra] = (await listed(pair.lender, "/providers")).filter((p) => p.display_name === name);
      expect(extra).toEqual([]);
      expect(provider).toMatchObject({
        kind: "chatgpt_codex",
        credential_type: "oauth",
        subscription: true,
        visibility: "private",
        credential_set: true,
        models: [{ id: "plugin-lend-codex" }],
      });
      expect(Date.parse(provider.credential_expires_at)).toBe(expires);
      expect(shows(JSON.stringify(provider))).toEqual([]);
      expect((await shares()).filter((s) => s.provider.id === provider.id).map((s) => s.grantee.id)).toEqual([pair.borrower.id]);
      expect(run.stored.get("keep-fresh")).toEqual({
        logins: [{ origin: new URL(BASE!).origin, owner: ownerOf(pair.lender), provider: provider.id, credential: "cred_codex", expires }],
      });
      expect(JSON.stringify(run.stored.get("keep-fresh"))).not.toContain(pair.lender.session.bearer);

      const renewed = expires + 3_600_000;
      const renewedList = { credential: { list: async () => [credential({ access: `${access}-renewed`, expires: renewed })] } };
      // The session switched to another account on the same server: the server answers its PATCH
      // 404, which must not drop the lender's login.
      const other = new AbortController();
      const otherRun = startKeepFresh({
        client: createApiClient(configOf(pair.borrower)),
        origin: new URL(BASE!).origin,
        owner: ownerOf(pair.borrower),
        opencode: renewedList,
        storage: run.ctx.storage,
        signal: other.signal,
        sleep: async () => other.abort(),
      });
      await otherRun;
      expect(run.stored.get("keep-fresh")).toMatchObject({ logins: [{ provider: provider.id, expires }] });
      expect(Date.parse((await listed(pair.lender, "/providers")).find((p) => p.id === provider.id)?.credential_expires_at)).toBe(expires);

      const controller = new AbortController();
      const keeping = startKeepFresh({
        client: createApiClient(configOf(pair.lender)),
        origin: new URL(BASE!).origin,
        owner: ownerOf(pair.lender),
        opencode: renewedList,
        storage: run.ctx.storage,
        signal: controller.signal,
      });
      const fresh = await poll(
        "the renewed expiry on the server",
        async () => (await listed(pair.lender, "/providers")).find((p) => p.id === provider.id),
        (p) => Date.parse(p?.credential_expires_at) === renewed,
      );
      controller.abort();
      await keeping;
      expect(fresh.credential_set).toBe(true);
      expect(run.stored.get("keep-fresh")).toMatchObject({ logins: [{ provider: provider.id, expires: renewed }] });
    },
    TEST_TIMEOUT_MS,
  );

  test(
    "registers a GitHub Copilot sign-in and an OpenCode Go key, each model with its wire API",
    async () => {
      const id = crypto.randomUUID();
      const copilotToken = `mock-cred-copilot-${id}`;
      const goKey = `mock-cred-go-${id}`;
      const copilot = `Copilot ${id.slice(0, 6)}`;
      const go = `Go ${id.slice(0, 6)}`;
      const opencode = {
        credentials: [
          { id: "cred_copilot", integrationID: "github-copilot", label: "OAuth", active: true, value: { type: "oauth", methodID: "device", access: copilotToken, refresh: copilotToken, expires: 0 } },
          { id: "cred_go", integrationID: "opencode-go", label: "API key", active: true, value: { type: "key", key: goKey } },
        ],
        providers: [
          firstParty("github-copilot", copilot, "https://api.githubcopilot.com"),
          firstParty("opencode-go", go, "https://opencode.ai/inference/go/openai/v1"),
        ],
        models: [
          chatModel("github-copilot", "plugin-lend-copilot"),
          chatModel("github-copilot", "plugin-lend-copilot-responses", "@opencode/ai/providers/openai-compatible-responses"),
          chatModel("opencode-go", "plugin-lend-go-chat"),
          chatModel("opencode-go", "plugin-lend-go-messages", "@opencode/ai/providers/anthropic"),
          chatModel("opencode-go", "plugin-lend-go-gemini", "@opencode/ai/providers/google"),
        ],
      };
      const register = (name: string) =>
        slash(pair.lender, "lend", ["Share a provider from OpenCode", name, "Continue", true, undefined], { opencode });
      const mine = async (name: string) => (await listed(pair.lender, "/providers")).filter((p) => p.display_name === name);

      const runs = [await register(copilot), await register(go)];
      for (const run of runs) {
        expect(run.toasts.map((t) => t.title)).toEqual(["Provider registered"]);
        const visible = JSON.stringify({ shown: run.shown, toasts: run.toasts });
        expect(visible).not.toContain(copilotToken);
        expect(visible).not.toContain(goKey);
      }
      const [copilotProvider] = await mine(copilot);
      expect(copilotProvider).toMatchObject({
        kind: "github_copilot",
        credential_type: "oauth",
        subscription: true,
        visibility: "private",
        models: [{ id: "plugin-lend-copilot" }, { id: "plugin-lend-copilot-responses" }],
        wire_apis: { "plugin-lend-copilot": "chat_completions", "plugin-lend-copilot-responses": "responses" },
      });
      expect(copilotProvider).not.toHaveProperty("credential_expires_at");
      const [goProvider] = await mine(go);
      expect(goProvider).toMatchObject({
        kind: "opencode_go",
        credential_type: "api_key",
        subscription: true,
        wire_apis: { "plugin-lend-go-chat": "chat_completions", "plugin-lend-go-messages": "anthropic_messages" },
      });
      expect(goProvider.models.map((m: Json) => m.id)).toEqual(["plugin-lend-go-chat", "plugin-lend-go-messages"]);
    },
    TEST_TIMEOUT_MS,
  );
});
