import { expect } from "bun:test";
import type { MockUpstream } from "../mocks/upstream";

export const BASE = process.env.TS_E2E_BASE_URL?.replace(/\/+$/, "");
export const ORIGIN = process.env.TS_E2E_ALLOWED_ORIGIN ?? "http://localhost:5173";

export function url(path: string): string {
  const atRoot = path.startsWith("/v1/") || path === "/healthz";
  return `${BASE}${atRoot ? "" : "/api"}${path}`;
}

if (!BASE) {
  console.warn("tests/e2e skipped: TS_E2E_BASE_URL is unset; run tests/scripts/e2e-env.sh");
}

export const TEST_TIMEOUT_MS = 60_000;
const REQUEST_TIMEOUT_MS = 15_000;
const POLL_TIMEOUT_MS = 10_000;

// Must match tests/fixtures/rate-card.sql; only PRICED_MODEL is on the card.
export const PRICED_MODEL = "ts-mock-priced";
export const UNPRICED_MODEL = "ts-mock-unpriced";
// nano-USD per token: input 1000, output 2000, cache_read 500, cache_write 1250, reasoning 2000.
export const RATE_CARD = { source: "synthetic-test-fixture", version: "synthetic-v1" } as const;

// Untyped JSON: each test asserts the fields it relies on.
export type Json = any;

export type Session = { bearer: string } | { cookie: string };
export type User = { id: string; handle: string; session: { bearer: string }; key: string };
export type HttpResult = { status: number; headers: Headers; text: string; body: Json };

export function randomHex(bytes = 5): string {
  return Array.from(crypto.getRandomValues(new Uint8Array(bytes)), (b) => b.toString(16).padStart(2, "0")).join("");
}

export function once<T>(fn: () => Promise<T>): () => Promise<T> {
  let pending: Promise<T> | undefined;
  return () => (pending ??= fn());
}

// The harness owns this mock and the server allow-lists its port: never close it.
export const mockUpstream = once(async (): Promise<MockUpstream> => {
  // Lazy, so these files load and skip without the mock.
  const { sharedMockUpstream } = await import("../mocks/upstream");
  return sharedMockUpstream();
});

export async function call(
  method: string,
  path: string,
  opts: { session?: Session; key?: string; body?: unknown; headers?: Record<string, string> } = {},
): Promise<HttpResult> {
  const headers: Record<string, string> = { accept: "application/json", ...opts.headers };
  if (opts.body !== undefined) headers["content-type"] = "application/json";
  if (opts.key) headers.authorization = `Bearer ${opts.key}`;
  else if (opts.session && "bearer" in opts.session) headers.authorization = `Bearer ${opts.session.bearer}`;
  else if (opts.session) {
    headers.cookie = `ts_session=${opts.session.cookie}`;
    // Contract: cookie-authenticated state changes need an allow-listed Origin.
    if (method !== "GET") headers.origin ??= ORIGIN;
  }
  const res = await fetch(url(path), {
    method,
    headers,
    body: opts.body === undefined ? undefined : JSON.stringify(opts.body),
    redirect: "manual",
    signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
  });
  const text = await res.text();
  const body = res.headers.get("content-type")?.includes("json") && text ? JSON.parse(text) : undefined;
  return { status: res.status, headers: res.headers, text, body };
}

export function must(res: HttpResult, status: number, what: string): Json {
  if (res.status !== status) {
    throw new Error(`${what}: expected HTTP ${status}, got ${res.status}: ${res.text.slice(0, 500)}`);
  }
  return res.body;
}

export async function poll<T>(what: string, read: () => Promise<T>, done: (v: T) => boolean, timeoutMs = POLL_TIMEOUT_MS): Promise<T> {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    const value = await read();
    if (done(value)) return value;
    if (Date.now() > deadline) {
      throw new Error(`timed out after ${timeoutMs} ms waiting for ${what}; last: ${JSON.stringify(value).slice(0, 1500)}`);
    }
    await Bun.sleep(200);
  }
}

export async function within<T>(promise: Promise<T>, ms: number, what: string): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const timeout = new Promise<never>((_, reject) => {
    timer = setTimeout(() => reject(new Error(`${what} did not happen within ${ms} ms`)), ms);
  });
  try {
    return await Promise.race([promise, timeout]);
  } finally {
    clearTimeout(timer);
  }
}

// Money is compared as exact BigInt nano-USD, never as a float.
const MONEY_AMOUNT = /^-?(0|[1-9][0-9]{0,9})(\.[0-9]{1,9})?$/;

export function nano(money: Json): bigint {
  if (money?.currency !== "USD" || typeof money.amount !== "string" || !MONEY_AMOUNT.test(money.amount)) {
    throw new Error(`not a contract Money value: ${JSON.stringify(money)}`);
  }
  const negative = money.amount.startsWith("-");
  const [whole, fraction = ""] = money.amount.replace("-", "").split(".");
  const value = BigInt(whole) * 1_000_000_000n + BigInt(fraction.padEnd(9, "0"));
  return negative ? -value : value;
}

export function usd(nanoUsd: bigint): { amount: string; currency: "USD" } {
  if (nanoUsd <= 0n) throw new Error(`usd() formats positive amounts only, got ${nanoUsd}`);
  const digits = nanoUsd.toString().padStart(10, "0");
  const fraction = digits.slice(-9).replace(/0+$/, "");
  return { amount: fraction ? `${digits.slice(0, -9)}.${fraction}` : digits.slice(0, -9), currency: "USD" };
}

export async function newUser(): Promise<User> {
  const handle = `e2e_${randomHex()}`;
  const session = must(
    await call("POST", "/auth/register", { body: { handle, display_name: `E2E ${handle}`, password: `pw-${crypto.randomUUID()}`, session_mode: "bearer" } }),
    201,
    `register ${handle}`,
  );
  const auth = { bearer: session.token as string };
  const created = must(await call("POST", "/me/api-keys", { session: auth, body: { name: "e2e" } }), 201, "create proxy key");
  return { id: session.user.id, handle, session: auth, key: created.secret };
}

export async function befriend(from: User, to: User): Promise<Json> {
  const request = must(
    await call("POST", "/friend-requests", { session: from.session, body: { handle: to.handle } }),
    201,
    "send friend request",
  );
  return must(await call("POST", `/friend-requests/${request.id}/accept`, { session: to.session }), 200, "accept friend request");
}

export type Lent = { provider: Json; credential: string };

// A unique credential per provider lets tests count that provider's upstream calls.
export async function createMockProvider(owner: User, models: string[]): Promise<Lent> {
  const mock = await mockUpstream();
  const credential = `mock-cred-${crypto.randomUUID()}`;
  const res = await call("POST", "/providers", {
    session: owner.session,
    body: {
      kind: "openai_compatible",
      display_name: `e2e mock ${randomHex(3)}`,
      base_url: `${mock.url}/v1`,
      credential,
      models,
      visibility: "friends",
    },
  });
  if (res.status !== 201) {
    throw new Error(
      `provider at the mock upstream (${mock.url}/v1) was refused: HTTP ${res.status}: ${res.text.slice(0, 500)}. ` +
        "The harness allow-lists the mock via TS_UPSTREAM_ALLOW_INSECURE_HOSTS, so this is a defect.",
    );
  }
  return { provider: res.body, credential };
}

export type ShareTerms = {
  models: string[];
  ends_at?: string;
  request_limit?: number;
  usd_limit?: ReturnType<typeof usd>;
  max_output_tokens?: number;
};

export async function createShare(lender: User, providerId: string, grantee: User, terms: ShareTerms): Promise<Json> {
  return must(
    await call("POST", "/shares", {
      session: lender.session,
      headers: { "idempotency-key": crypto.randomUUID() },
      body: {
        provider_id: providerId,
        grantee: { type: "user", id: grantee.id },
        approval_mode: "auto",
        ends_at: new Date(Date.now() + 3_600_000).toISOString(),
        ...terms,
      },
    }),
    201,
    "create share",
  );
}

export type Pair = { lender: User; borrower: User };

export async function friendsPair(): Promise<Pair> {
  const [lender, borrower] = await Promise.all([newUser(), newUser()]);
  await befriend(borrower, lender);
  return { lender, borrower };
}

export async function lend(pair: Pair, providerModels: string[], terms: ShareTerms): Promise<Lent & { share: Json }> {
  const lent = await createMockProvider(pair.lender, providerModels);
  const share = await createShare(pair.lender, lent.provider.id, pair.borrower, terms);
  return { ...lent, share };
}

export function upstreamCalls(mock: MockUpstream, credential: string) {
  return mock.requests.filter((r) => r.headers.authorization === `Bearer ${credential}`);
}

function chatBody(model: string, stream = false) {
  return { model, stream, messages: [{ role: "user", content: "e2e ping" }] };
}

export async function chat(key: string, model: string): Promise<HttpResult> {
  return call("POST", "/v1/chat/completions", { key, body: chatBody(model) });
}

export async function openStream(key: string, model: string, signal: AbortSignal): Promise<Response> {
  return fetch(url("/v1/chat/completions"), {
    method: "POST",
    headers: { authorization: `Bearer ${key}`, "content-type": "application/json", accept: "text/event-stream" },
    body: JSON.stringify(chatBody(model, true)),
    signal,
  });
}

export type StreamResult = { data: string[]; done: boolean; error?: string };

// Never rejects: a broken stream is reported in `error`.
export async function readSSE(res: Response): Promise<StreamResult> {
  const result: StreamResult = { data: [], done: false };
  if (!res.body) return { ...result, error: "response has no body" };
  const reader = res.body.getReader();
  const decoder = new TextDecoder();
  let buffer = "";
  try {
    for (;;) {
      const { value, done } = await reader.read();
      if (done) break;
      buffer += decoder.decode(value, { stream: true });
      for (let nl = buffer.indexOf("\n"); nl >= 0; nl = buffer.indexOf("\n")) {
        const line = buffer.slice(0, nl).trim();
        buffer = buffer.slice(nl + 1);
        if (!line.startsWith("data:")) continue;
        const data = line.slice(5).trim();
        if (data === "[DONE]") result.done = true;
        else result.data.push(data);
      }
    }
  } catch (err) {
    result.error = String(err);
  }
  return result;
}

export function streamedText(stream: StreamResult): string {
  return stream.data.map((d) => JSON.parse(d).choices?.[0]?.delta?.content ?? "").join("");
}

export async function usageEvents(user: User): Promise<Json[]> {
  return must(await call("GET", "/usage?role=borrower&limit=100", { session: user.session }), 200, "list usage").items;
}

export async function usageIds(user: User): Promise<Set<string>> {
  return new Set((await usageEvents(user)).map((e) => e.id));
}

export async function newUsageEvent(user: User, seen: Set<string>, ready: (ev: Json) => boolean = () => true): Promise<Json> {
  const fresh = await poll(
    `a new usage event for ${user.handle}`,
    async () => (await usageEvents(user)).filter((e) => !seen.has(e.id)),
    (events) => events.some(ready),
  );
  if (fresh.length !== 1) {
    throw new Error(`one proxied request must record exactly one usage event, got ${fresh.length}: ${JSON.stringify(fresh)}`);
  }
  return fresh[0];
}

export async function resolvedUsageEvent(user: User, seen: Set<string>, model: string): Promise<Json> {
  try {
    return await newUsageEvent(user, seen, (e) => e.resolution === "resolved");
  } catch (err) {
    const latest = (await usageEvents(user)).find((e) => !seen.has(e.id));
    if (latest?.resolution === "unresolved_pricing") {
      throw new Error(`usage for model ${model} stayed unresolved_pricing: the server did not price it from the synthetic rate card (finding)`);
    }
    throw err;
  }
}

export async function balances(user: User): Promise<Json> {
  return must(await call("GET", "/balances", { session: user.session }), 200, "get balances");
}

// A missing entry reads as zero.
export function netWith(summary: Json, userId: string): bigint {
  const entry = summary.entries.find((e: Json) => e.counterparty.type === "user" && e.counterparty.id === userId);
  return entry ? nano(entry.net) : 0n;
}

export function moneyView(summary: Json) {
  return {
    total: nano(summary.total),
    you_owe: nano(summary.you_owe),
    you_are_owed: nano(summary.you_are_owed),
    entries: summary.entries.map((e: Json) => `${e.counterparty.type}:${e.counterparty.id}=${nano(e.net)}`).sort(),
  };
}

export async function expectNotCountedAsZero(user: User, ev: Json, before: Json): Promise<void> {
  const after = await poll("unresolved_count to rise", () => balances(user), (b) => b.unresolved_count > before.unresolved_count);
  expect(after.unresolved_count).toBe(before.unresolved_count + 1);
  expect(moneyView(after)).toEqual(moneyView(before));
  const expenses = must(await call("GET", "/expenses?limit=100", { session: user.session }), 200, "list expenses").items;
  expect(expenses.filter((e: Json) => e.usage_event_id === ev.id)).toEqual([]);
}

export function expectRejected(res: HttpResult, status: number, code?: string): void {
  expect(res.status).toBe(status);
  if (code) expect(res.body?.error?.code).toBe(code);
}
