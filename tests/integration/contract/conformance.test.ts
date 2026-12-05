import { describe, expect, test } from "bun:test";
import { poll } from "../../e2e/helpers";
import { sharedMockUpstream } from "../../mocks/upstream";
import { CONTRACT_PATH, type Json, deref, operations, validate } from "./schema";

const BASE = process.env.TS_E2E_BASE_URL?.replace(/\/+$/, "");
if (!BASE) {
  console.warn("tests/integration/contract/conformance.test.ts skipped: TS_E2E_BASE_URL is unset; run it through tests/scripts/e2e-env.sh");
}

// Set only by tests/scripts/e2e-env.sh, which also points every fixed and default provider base at
// the mock upstream. A Responses-wire model exists only on a subscription kind, which is created
// here with its base_url on the mock as well.
const TEST_BASE = process.env.TS_E2E_UPSTREAM_TEST_BASE_URL;

const TEST_TIMEOUT_MS = 60_000;
const REQUEST_TIMEOUT_MS = 15_000;
// On tests/fixtures/rate-card.sql, so usage, expense and balance bodies carry cost fields.
const MODEL = "ts-mock-priced";

const OPERATIONS = operations();
const BY_ROUTE = new Map(OPERATIONS.map((op) => [`${op.method} ${op.path}`, op]));
const verified = new Map<string, Set<number>>();

type Init = {
  params?: Record<string, string>;
  query?: Record<string, string>;
  token?: string;
  body?: unknown;
  headers?: Record<string, string>;
};

async function checked(method: string, pathTemplate: string, status: number, init: Init = {}): Promise<Json> {
  const op = BY_ROUTE.get(`${method.toLowerCase()} ${pathTemplate}`);
  if (!op) throw new Error(`${method} ${pathTemplate} is not an operation in ${CONTRACT_PATH}`);
  const where = `${CONTRACT_PATH} paths["${pathTemplate}"].${op.method} (${op.id})`;
  if (!op.spec.responses[status]) throw new Error(`test bug: ${where} does not document HTTP ${status}`);
  checkRequestBody(op.spec, where, status, init.body);

  const path = pathTemplate.replace(/\{(\w+)\}/g, (_, name: string) => {
    const value = init.params?.[name];
    if (value === undefined) throw new Error(`test bug: no value for path parameter {${name}}`);
    return encodeURIComponent(value);
  });
  const query = init.query ? `?${new URLSearchParams(init.query)}` : "";
  const headers: Record<string, string> = { accept: "application/json", ...init.headers };
  if (init.token) headers.authorization = `Bearer ${init.token}`;
  if (init.body !== undefined) headers["content-type"] = "application/json";
  const label = `${method} ${op.prefix}${path}`;

  const done = new AbortController();
  try {
    const res = await fetch(`${BASE}${op.prefix}${path}${query}`, {
      method,
      headers,
      body: init.body === undefined ? undefined : JSON.stringify(init.body),
      redirect: "manual",
      signal: AbortSignal.any([done.signal, AbortSignal.timeout(REQUEST_TIMEOUT_MS)]),
    });
    const mediaType = res.headers.get("content-type")?.split(";")[0].trim().toLowerCase() ?? "";
    const payload = await (mediaType === "text/event-stream" ? firstEventData(res) : res.text()).catch((err) => {
      throw new Error(`${label} -> HTTP ${res.status}: reading the body failed (limit ${REQUEST_TIMEOUT_MS} ms): ${err}`);
    });
    const documented = op.spec.responses[res.status];
    if (!documented) {
      throw new Error(
        `${label} -> HTTP ${res.status}, which ${where} does not document ` +
          `(documented: ${Object.keys(op.spec.responses).join(", ")}); body: ${payload.slice(0, 300)}`,
      );
    }
    const { problems, body } = conformance(deref(documented), res, mediaType, payload);
    if (res.status !== status) problems.unshift(`expected HTTP ${status}`);
    if (documented.$ref === "#/components/responses/NotFound" && body?.error?.code !== "not_found") problems.push("NotFound code is not not_found");
    if (problems.length) {
      throw new Error(
        `${label} -> HTTP ${res.status} does not conform to ${where} responses["${res.status}"]:\n  ` +
          `${problems.join("\n  ")}\n  body: ${payload.slice(0, 300)}`,
      );
    }
    verified.set(op.id, (verified.get(op.id) ?? new Set<number>()).add(res.status));
    return body;
  } finally {
    done.abort();
  }
}

// A 400 probe the contract accepts, or a happy path it rejects, would test nothing.
function checkRequestBody(spec: Json, where: string, status: number, body: unknown): void {
  const schema = spec.requestBody?.content?.["application/json"]?.schema;
  if (body === undefined || !schema) return;
  const errors = validate(schema, body);
  if (status < 300 && errors.length) throw new Error(`test bug: request body violates ${where}: ${errors.join("; ")}`);
  if (status === 400 && !errors.length) throw new Error(`test bug: the HTTP 400 probe body is valid per ${where}`);
}

function conformance(response: Json, res: Response, mediaType: string, payload: string): { problems: string[]; body: Json } {
  const problems: string[] = [];
  for (const [name, header] of Object.entries(response.headers ?? {}) as [string, Json][]) {
    const value = res.headers.get(name);
    if (value === null) problems.push(`missing ${name} header`);
    else problems.push(...validate(header.schema, /^\d+$/.test(value) ? Number(value) : value, name));
  }
  const content = response.content ?? {};
  if (Object.keys(content).length === 0) {
    if (payload !== "") problems.push(`expected no body, got ${payload.length} bytes`);
    return { problems, body: undefined };
  }
  if (!Object.hasOwn(content, mediaType)) {
    problems.push(`content-type "${mediaType}" is not one of: ${Object.keys(content).join(", ")}`);
    return { problems, body: undefined };
  }
  let body: Json;
  try {
    body = JSON.parse(payload);
  } catch {
    problems.push(`${mediaType} body is not JSON`);
    return { problems, body: undefined };
  }
  problems.push(...validate(content[mediaType].schema, body));
  return { problems, body };
}

async function firstEventData(res: Response): Promise<string> {
  if (!res.body) throw new Error("event stream has no body");
  const reader = res.body.getReader();
  const decoder = new TextDecoder();
  let buffer = "";
  for (;;) {
    const { value, done } = await reader.read();
    if (done) throw new Error("event stream ended before its first event");
    buffer += decoder.decode(value, { stream: true }).replace(/\r\n?/g, "\n");
    for (let end = buffer.indexOf("\n\n"); end >= 0; end = buffer.indexOf("\n\n")) {
      const data = buffer
        .slice(0, end)
        .split("\n")
        .filter((line) => line.startsWith("data:"))
        .map((line) => line.slice(5).replace(/^ /, ""));
      buffer = buffer.slice(end + 2);
      if (data.length) return data.join("\n");
    }
  }
}

const unknownId = () => crypto.randomUUID();
const handle = () => `conf_${crypto.randomUUID().replaceAll("-", "").slice(0, 12)}`;
const idempotency = () => ({ "idempotency-key": crypto.randomUUID() });
const inAnHour = () => new Date(Date.now() + 3_600_000).toISOString();
const terms = () => ({ ends_at: inAnHour(), models: [MODEL] });
const chatBody = (model: string) => ({ model, messages: [{ role: "user", content: "conformance ping" }] });

type User = { id: string; handle: string; token: string; key: string };

async function newUser(): Promise<User> {
  const h = handle();
  const session = await checked("POST", "/auth/register", 201, {
    body: { handle: h, display_name: `Conf ${h}`, password: `conf-pw-${crypto.randomUUID()}`, session_mode: "bearer" },
  });
  if (typeof session.token !== "string") throw new Error("register with session_mode bearer returned no token (contract SessionMode)");
  const created = await checked("POST", "/me/api-keys", 201, { token: session.token, body: { name: "conformance" } });
  return { id: session.user.id, handle: h, token: session.token, key: created.secret };
}

async function befriend(from: User, to: User): Promise<void> {
  const request = await checked("POST", "/friend-requests", 201, { token: from.token, body: { handle: to.handle } });
  await checked("POST", "/friend-requests/{requestId}/{decision}", 200, {
    token: to.token,
    params: { requestId: request.id, decision: "accept" },
  });
}

async function friendsPair(): Promise<{ lender: User; borrower: User }> {
  const [lender, borrower] = [await newUser(), await newUser()];
  await befriend(borrower, lender);
  return { lender, borrower };
}

async function mockProvider(owner: User): Promise<Json> {
  const mock = await sharedMockUpstream();
  return checked("POST", "/providers", 201, {
    token: owner.token,
    body: {
      kind: "openai_compatible",
      display_name: "conformance mock",
      base_url: `${mock.url}/v1`,
      credential: `conf-cred-${crypto.randomUUID()}`,
      models: [MODEL],
      visibility: "friends",
    },
  });
}

async function responsesProvider(owner: User): Promise<Json> {
  const mock = await sharedMockUpstream();
  return checked("POST", "/providers", 201, {
    token: owner.token,
    body: {
      kind: "github_copilot",
      credential_type: "oauth",
      subscription: true,
      display_name: "conformance responses",
      base_url: mock.url,
      credential: `conf-cred-${crypto.randomUUID()}`,
      models: [MODEL],
      wire_apis: { [MODEL]: "responses" },
      visibility: "friends",
    },
  });
}

async function shareWith(lender: User, providerId: string, borrower: User): Promise<Json> {
  return checked("POST", "/shares", 201, {
    token: lender.token,
    headers: idempotency(),
    body: { provider_id: providerId, grantee: { type: "user", id: borrower.id }, approval_mode: "auto", ...terms() },
  });
}

describe.skipIf(!BASE)("contract conformance", () => {
  test(
    "system and auth",
    async () => {
      await checked("GET", "/healthz", 200);
      const h = handle();
      const password = `conf-pw-${crypto.randomUUID()}`;
      await checked("POST", "/auth/register", 400, { body: { handle: "NO", display_name: "x", password } });
      const registered = await checked("POST", "/auth/register", 201, {
        body: { handle: h, display_name: "Conf", password, session_mode: "bearer" },
      });
      await checked("POST", "/auth/login", 400, { body: { handle: h } });
      await checked("POST", "/auth/login", 401, { body: { handle: h, password: `wrong-${password}` } });
      const { token } = await checked("POST", "/auth/login", 200, { body: { handle: h, password, session_mode: "bearer" } });
      await checked("GET", "/me", 200, { token: registered.token });
      await checked("GET", "/me/preferences", 200, { token: registered.token });
      await checked("PUT", "/me/preferences", 400, { token: registered.token, body: { theme: "Not-A-Theme", mode: "dark" } });
      await checked("PUT", "/me/preferences", 200, { token: registered.token, body: { theme: "catppuccin", mode: "dark" } });
      await checked("GET", "/me/preferences", 200, { token: registered.token });
      await checked("POST", "/me/api-keys", 400, { token, body: { name: "" } });
      const key = await checked("POST", "/me/api-keys", 201, { token, body: { name: "conformance" } });
      await checked("GET", "/me/api-keys", 200, { token, query: { limit: "10" } });
      await checked("DELETE", "/me/api-keys/{keyId}", 204, { token, params: { keyId: key.id } });
      await checked("DELETE", "/me/api-keys/{keyId}", 404, { token, params: { keyId: unknownId() } });
      await checked("POST", "/auth/logout", 204, { token });
      await checked("GET", "/me", 401, { token });
      const session = registered.token;
      await checked("POST", "/me/password", 400, { token: session, body: { current_password: password, new_password: "short" } });
      await checked("POST", "/me/password", 204, { token: session, body: { current_password: password, new_password: `conf-pw-${crypto.randomUUID()}` } });
      await checked("POST", "/auth/logout-all", 400, { token: session, body: { everywhere: true } });
      await checked("POST", "/auth/logout-all", 204, { token: session, body: { keep_current: true } });
      await checked("POST", "/auth/logout-all", 204, { token: session });
      await checked("GET", "/me", 401, { token: session });
    },
    TEST_TIMEOUT_MS,
  );

  test(
    "friends",
    async () => {
      const [a, b, c] = [await newUser(), await newUser(), await newUser()];
      await checked("POST", "/friend-requests", 400, { token: a.token, body: { handle: "Not A Handle" } });
      await checked("POST", "/friend-requests", 404, { token: a.token, body: { handle: handle() } });
      const request = await checked("POST", "/friend-requests", 201, { token: a.token, body: { handle: b.handle } });
      await checked("GET", "/friend-requests", 200, { token: a.token, query: { direction: "outgoing" } });
      await checked("GET", "/friend-requests", 200, { token: b.token });
      await checked("POST", "/friend-requests/{requestId}/{decision}", 404, {
        token: b.token,
        params: { requestId: unknownId(), decision: "accept" },
      });
      await checked("POST", "/friend-requests/{requestId}/{decision}", 200, {
        token: b.token,
        params: { requestId: request.id, decision: "accept" },
      });
      await befriend(c, a);
      await checked("GET", "/friends", 200, { token: a.token });
      await checked("DELETE", "/friends/{userId}", 204, { token: a.token, params: { userId: c.id } });
      await checked("DELETE", "/friends/{userId}", 404, { token: a.token, params: { userId: unknownId() } });
    },
    TEST_TIMEOUT_MS,
  );

  test(
    "groups",
    async () => {
      const { lender: owner, borrower: friend } = await friendsPair();
      const token = owner.token;
      await checked("POST", "/groups", 400, { token, body: { name: "" } });
      const group = await checked("POST", "/groups", 201, { token, body: { name: "conf group", description: "synthetic" } });
      const params = { groupId: group.id };
      await checked("GET", "/groups", 200, { token });
      await checked("GET", "/groups/{groupId}", 200, { token, params });
      await checked("GET", "/groups/{groupId}", 404, { token, params: { groupId: unknownId() } });
      await checked("PATCH", "/groups/{groupId}", 400, { token, params, body: { name: "" } });
      await checked("PATCH", "/groups/{groupId}", 200, { token, params, body: { name: "conf group renamed" } });
      await checked("POST", "/groups/{groupId}/members", 400, { token, params, body: {} });
      await checked("POST", "/groups/{groupId}/members", 201, { token, params, body: { user_id: friend.id } });
      await checked("GET", "/groups/{groupId}/members", 200, { token, params });
      await checked("GET", "/groups/{groupId}/members", 404, { token, params: { groupId: unknownId() } });
      await checked("DELETE", "/groups/{groupId}/members/{userId}", 204, { token, params: { ...params, userId: friend.id } });
      await checked("DELETE", "/groups/{groupId}/members/{userId}", 404, {
        token,
        params: { groupId: unknownId(), userId: friend.id },
      });
    },
    TEST_TIMEOUT_MS,
  );

  test(
    "providers, shares and borrowing",
    async () => {
      const { lender, borrower } = await friendsPair();
      const token = lender.token;
      await checked("POST", "/providers", 400, { token, body: { kind: "openai_compatible" } });
      const provider = await mockProvider(lender);
      const providerParams = { providerId: provider.id };
      await checked("GET", "/providers", 200, { token });
      await checked("GET", "/providers/{providerId}", 200, { token, params: providerParams });
      await checked("GET", "/providers/{providerId}", 404, { token, params: { providerId: unknownId() } });
      await checked("PATCH", "/providers/{providerId}", 400, { token, params: providerParams, body: { models: [] } });
      await checked("PATCH", "/providers/{providerId}", 200, { token, params: providerParams, body: { display_name: "conf renamed" } });

      await checked("POST", "/shares", 400, { token, headers: idempotency(), body: {} });
      const share = await shareWith(lender, provider.id, borrower);
      const params = { shareId: share.id };
      await checked("GET", "/shares", 200, { token, query: { status: "active" } });
      await checked("GET", "/shares/{shareId}", 200, { token, params });
      await checked("GET", "/shares/{shareId}", 200, { token: borrower.token, params });
      await checked("GET", "/shares/{shareId}", 404, { token, params: { shareId: unknownId() } });
      await checked("PATCH", "/shares/{shareId}", 400, { token, params, body: { request_limit: 0 } });
      await checked("PATCH", "/shares/{shareId}", 200, { token, params, body: { request_limit: 100 } });
      await checked("POST", "/shares/{shareId}/{action}", 200, { token, params: { ...params, action: "pause" } });
      await checked("POST", "/shares/{shareId}/{action}", 200, { token, params: { ...params, action: "resume" } });
      await checked("POST", "/shares/{shareId}/{action}", 404, { token, params: { shareId: unknownId(), action: "pause" } });
      await checked("GET", "/borrow", 200, { token: borrower.token });

      const doomed = await mockProvider(lender);
      await checked("DELETE", "/providers/{providerId}", 204, { token, params: { providerId: doomed.id } });
      await checked("DELETE", "/providers/{providerId}", 404, { token, params: { providerId: unknownId() } });
    },
    TEST_TIMEOUT_MS,
  );

  test(
    "share requests: ask, decline, counter and accept",
    async () => {
      const { lender: owner, borrower: requester } = await friendsPair();
      const provider = await mockProvider(owner);
      const ask = (status: number, body: unknown) =>
        checked("POST", "/share-requests", status, { token: requester.token, headers: idempotency(), body });
      await ask(400, {});
      await ask(404, { provider_id: unknownId(), terms: terms() });

      const declined = await ask(201, { provider_id: provider.id, terms: terms(), message: "synthetic" });
      await checked("GET", "/share-requests", 200, { token: owner.token });
      await checked("GET", "/share-requests", 200, { token: requester.token, query: { direction: "outgoing", status: "pending" } });
      await checked("POST", "/share-requests/{requestId}/decline", 200, { token: owner.token, params: { requestId: declined.id } });

      const countered = await ask(201, { provider_id: provider.id, terms: terms() });
      const params = { requestId: countered.id };
      await checked("POST", "/share-requests/{requestId}/counter", 400, { token: owner.token, params, body: {} });
      await checked("POST", "/share-requests/{requestId}/counter", 200, { token: owner.token, params, body: { ...terms(), request_limit: 10 } });
      await checked("POST", "/share-requests/{requestId}/accept", 200, { token: requester.token, params });

      const missing = { requestId: unknownId() };
      await checked("POST", "/share-requests/{requestId}/accept", 404, { token: owner.token, params: missing });
      await checked("POST", "/share-requests/{requestId}/decline", 404, { token: owner.token, params: missing });
      await checked("POST", "/share-requests/{requestId}/counter", 404, { token: owner.token, params: missing, body: terms() });
    },
    TEST_TIMEOUT_MS,
  );

  test(
    "proxy, usage, balances and a settlement",
    async () => {
      const { lender, borrower } = await friendsPair();
      const provider = await mockProvider(lender);
      const share = await shareWith(lender, provider.id, borrower);
      const key = borrower.key;
      await checked("GET", "/v1/models", 200, { token: key });
      await checked("POST", "/v1/chat/completions", 400, { token: key, body: {} });
      await checked("POST", "/v1/chat/completions", 404, { token: key, body: chatBody(`${unknownId()}/${MODEL}`) });
      await checked("POST", "/v1/chat/completions", 200, { token: key, body: chatBody(`${share.id}/${MODEL}`) });

      await poll(
        "the chat's usage event",
        () => checked("GET", "/usage", 200, { token: borrower.token, query: { role: "borrower", share_id: share.id } }),
        (page) => page.items.length > 0,
      );
      const since = new Date(Date.now() - 3_600_000).toISOString();
      await checked("GET", "/usage", 200, { token: lender.token, query: { role: "lender", since } });
      await checked("GET", "/balances", 200, { token: borrower.token });

      const settle = (status: number, body: unknown) =>
        checked("POST", "/settlements", status, { token: borrower.token, headers: idempotency(), body });
      await settle(400, { to_user_id: lender.id, amount: { amount: "0", currency: "USD" } });
      await settle(404, { to_user_id: unknownId(), amount: { amount: "0.01", currency: "USD" } });
      const settlement = await settle(201, { to_user_id: lender.id, amount: { amount: "0.01", currency: "USD" }, note: "synthetic" });
      await checked("GET", "/settlements", 200, { token: lender.token });
      await checked("POST", "/settlements/{settlementId}/{decision}", 404, {
        token: lender.token,
        params: { settlementId: unknownId(), decision: "confirm" },
      });
      await checked("POST", "/settlements/{settlementId}/{decision}", 200, {
        token: lender.token,
        params: { settlementId: settlement.id, decision: "confirm" },
      });
      await checked("GET", "/expenses", 200, { token: borrower.token, query: { counterparty_id: lender.id } });
      await checked("GET", "/balances", 200, { token: lender.token });
    },
    TEST_TIMEOUT_MS,
  );

  test(
    "the Responses API passthrough",
    async () => {
      if (!TEST_BASE) throw new Error("TS_E2E_UPSTREAM_TEST_BASE_URL is unset; run this file through tests/scripts/e2e-env.sh");
      const { lender, borrower } = await friendsPair();
      const share = await shareWith(lender, (await responsesProvider(lender)).id, borrower);
      const key = borrower.key;
      const models = await checked("GET", "/v1/models", 200, { token: key });
      expect(models.data.find((m: Json) => m.id === `${share.id}/${MODEL}`)?.api).toBe("responses");
      await checked("POST", "/v1/responses", 400, { token: key, body: {} });
      await checked("POST", "/v1/responses", 404, { token: key, body: { model: `${unknownId()}/${MODEL}`, input: "conformance ping" } });
      const res = await checked("POST", "/v1/responses", 200, { token: key, body: { model: `${share.id}/${MODEL}`, input: "conformance ping" } });
      expect(res.object).toBe("response");
    },
    TEST_TIMEOUT_MS,
  );

  test(
    "notifications and the event stream",
    async () => {
      const [target, ...senders] = [await newUser(), await newUser(), await newUser()];
      for (const sender of senders) {
        await checked("POST", "/friend-requests", 201, { token: sender.token, body: { handle: target.handle } });
      }
      const token = target.token;
      const page = await poll(
        "two notifications",
        () => checked("GET", "/notifications", 200, { token, query: { limit: "100" } }),
        (p) => p.items.length >= 2,
      );
      await checked("GET", "/notifications", 200, { token, query: { unread: "true", limit: "1" } });
      const oldest = page.items.at(-1);
      // Replay after the oldest id, so the first frame arrives without waiting for a live event.
      const sse = { accept: "text/event-stream" };
      await checked("GET", "/events", 200, { token, headers: { ...sse, "last-event-id": oldest.id } });
      await checked("GET", "/events", 400, { token, headers: { ...sse, "last-event-id": "not a valid id" } });
      await checked("POST", "/notifications/read", 400, { token, body: { ids: [] } });
      await checked("POST", "/notifications/read", 204, { token, body: { ids: [oldest.id] } });
    },
    TEST_TIMEOUT_MS,
  );

  test(
    "every authenticated operation answers 401 without credentials",
    async () => {
      const failures: string[] = [];
      for (const op of OPERATIONS.filter((o) => o.spec.security?.length !== 0 && o.spec.responses["401"])) {
        const params = Object.fromEntries(
          (op.spec.parameters ?? [])
            .map(deref)
            .filter((p: Json) => p.in === "path")
            .map((p: Json) => [p.name, deref(p.schema).enum?.[0] ?? unknownId()]),
        );
        await checked(op.method.toUpperCase(), op.path, 401, { params }).catch((err: Error) => failures.push(err.message));
      }
      if (failures.length) throw new Error(`${failures.length} operation(s) failed the 401 probe:\n${failures.join("\n")}`);
    },
    TEST_TIMEOUT_MS,
  );

  test("every operation in the contract was verified with a success status", () => {
    const unverified = OPERATIONS.filter((op) => ![...(verified.get(op.id) ?? [])].some((s) => s >= 200 && s < 300)).map(
      (op) => `${op.id} (${op.method.toUpperCase()} ${op.path})`,
    );
    expect(unverified).toEqual([]);
  });
});
