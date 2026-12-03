import type { MockUpstream } from "../mocks/upstream";

export const BASE = process.env.TS_E2E_BASE_URL?.replace(/\/+$/, "") || undefined;

if (!BASE) {
  console.warn(
    "tests/performance skipped: TS_E2E_BASE_URL is unset; run tests/scripts/e2e-env.sh <server-worktree> -- bun test ./tests/performance/<file>.test.ts",
  );
}

export const TEST_TIMEOUT_MS = 120_000;
const REQUEST_TIMEOUT_MS = 30_000;
const POLL_TIMEOUT_MS = 20_000;

// Only this model is on tests/fixtures/rate-card.sql.
export const PRICED_MODEL = "ts-mock-priced";
// Mock DEFAULT_USAGE on the card: 10 input × 1000 + 5 output × 2000 nano-USD.
export const COST_PER_REQUEST = 20_000n;
export const PER_USER_IN_FLIGHT = 16;

// Untyped JSON: each test asserts the fields it relies on.
export type Json = any;
type User = { id: string; handle: string; bearer: string; key: string };
type Result = { status: number; text: string; body: Json };
type StreamResult = { status: number; text: string; done: boolean; content: string; error?: string };

function url(path: string): string {
  const atRoot = path.startsWith("/v1/") || path === "/healthz";
  return `${BASE}${atRoot ? "" : "/api"}${path}`;
}

function randomHex(bytes: number): string {
  return Array.from(crypto.getRandomValues(new Uint8Array(bytes)), (b) => b.toString(16).padStart(2, "0")).join("");
}

export function once<T>(fn: () => Promise<T>): () => Promise<T> {
  let pending: Promise<T> | undefined;
  return () => (pending ??= fn());
}

function fail5xx(what: string, status: number, text: string): void {
  if (status >= 500) throw new Error(`${what}: server returned ${status}: ${text.slice(0, 500)}`);
}

export async function call(
  method: string,
  path: string,
  opts: { bearer?: string; body?: unknown; headers?: Record<string, string> } = {},
): Promise<Result> {
  const headers: Record<string, string> = { accept: "application/json", ...opts.headers };
  if (opts.body !== undefined) headers["content-type"] = "application/json";
  if (opts.bearer) headers.authorization = `Bearer ${opts.bearer}`;
  let res: Response;
  let text: string;
  try {
    res = await fetch(url(path), {
      method,
      headers,
      body: opts.body === undefined ? undefined : JSON.stringify(opts.body),
      redirect: "manual",
      signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
    });
    text = await res.text();
  } catch (err) {
    throw new Error(`${method} ${path} failed (timeout ${REQUEST_TIMEOUT_MS} ms): ${err}`);
  }
  fail5xx(`${method} ${path}`, res.status, text);
  let body: Json;
  try {
    body = text ? JSON.parse(text) : undefined;
  } catch {
    body = undefined;
  }
  return { status: res.status, text, body };
}

export function must(res: Result, status: number, what: string): Json {
  if (res.status !== status) throw new Error(`${what}: expected HTTP ${status}, got ${res.status}: ${res.text.slice(0, 500)}`);
  return res.body;
}

export async function poll<T>(what: string, read: () => Promise<T>, done: (v: T) => boolean): Promise<T> {
  const deadline = Date.now() + POLL_TIMEOUT_MS;
  for (;;) {
    const value = await read();
    if (done(value)) return value;
    if (Date.now() > deadline) {
      const last = JSON.stringify(value, (_, v) => (typeof v === "bigint" ? v.toString() : v));
      throw new Error(`timed out after ${POLL_TIMEOUT_MS} ms waiting for ${what}; last: ${last.slice(0, 1500)}`);
    }
    await Bun.sleep(200);
  }
}

export async function within<T>(promise: Promise<T>, ms: number, what: string): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const timeout = new Promise<never>((_, reject) => {
    timer = setTimeout(() => reject(new Error(`${what} did not finish within ${ms} ms`)), ms);
  });
  try {
    return await Promise.race([promise, timeout]);
  } finally {
    clearTimeout(timer);
  }
}

// Money is exact BigInt nano-USD, never a float.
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

async function newUser(): Promise<User> {
  const handle = `perf_${randomHex(6)}`;
  const session = must(
    await call("POST", "/auth/register", {
      body: { handle, display_name: `Perf ${handle}`, password: `pw-${crypto.randomUUID()}`, session_mode: "bearer" },
    }),
    201,
    `register ${handle}`,
  );
  const key = must(await call("POST", "/me/api-keys", { bearer: session.token, body: { name: "perf" } }), 201, "create proxy key");
  return { id: session.user.id, handle, bearer: session.token, key: key.secret };
}

export type Pair = { lender: User; borrower: User };

export async function friendsPair(): Promise<Pair> {
  const [lender, borrower] = await Promise.all([newUser(), newUser()]);
  const request = must(
    await call("POST", "/friend-requests", { bearer: borrower.bearer, body: { handle: lender.handle } }),
    201,
    "send friend request",
  );
  must(await call("POST", `/friend-requests/${request.id}/accept`, { bearer: lender.bearer }), 200, "accept friend request");
  return { lender, borrower };
}

// The harness owns this mock and allow-lists its port: never close it.
const pricedMock = async (): Promise<MockUpstream> => {
  const { sharedMockUpstream, DEFAULT_USAGE } = await import("../mocks/upstream");
  const mock = await sharedMockUpstream();
  // Other suites in this process may have left a different scenario on the shared model.
  mock.setScenario(PRICED_MODEL, { usage: DEFAULT_USAGE });
  return mock;
};

type Lent = Pair & { mock: MockUpstream; credential: string; provider: Json; share: Json; model: string };

export async function mockProvider(pair: Pair): Promise<{ mock: MockUpstream; credential: string; provider: Json }> {
  const mock = await pricedMock();
  const credential = `perf-cred-${crypto.randomUUID()}`;
  const provider = must(
    await call("POST", "/providers", {
      bearer: pair.lender.bearer,
      body: {
        kind: "openai_compatible",
        display_name: `perf mock ${randomHex(3)}`,
        base_url: `${mock.url}/v1`,
        credential,
        models: [PRICED_MODEL],
        visibility: "friends",
      },
    }),
    201,
    `register provider at the mock upstream ${mock.url}/v1`,
  );
  return { mock, credential, provider };
}

export async function lendPriced(pair: Pair, terms: Record<string, unknown> = {}): Promise<Lent> {
  const lent = await mockProvider(pair);
  const share = must(await createShare(pair, lent.provider.id, crypto.randomUUID(), terms), 201, "create share");
  return { ...pair, ...lent, share, model: `${share.id}/${PRICED_MODEL}` };
}

export function createShare(pair: Pair, providerId: string, idempotencyKey: string, terms: Record<string, unknown> = {}) {
  return call("POST", "/shares", {
    bearer: pair.lender.bearer,
    headers: { "idempotency-key": idempotencyKey },
    body: {
      provider_id: providerId,
      grantee: { type: "user", id: pair.borrower.id },
      approval_mode: "auto",
      ends_at: new Date(Date.now() + 3_600_000).toISOString(),
      models: [PRICED_MODEL],
      ...terms,
    },
  });
}

export function upstreamCalls(mock: MockUpstream, credential: string) {
  return mock.requests.filter((r) => r.headers.authorization === `Bearer ${credential}`);
}

function chatBody(model: string, stream: boolean, extra: Record<string, unknown>) {
  return { model, stream, messages: [{ role: "user", content: "perf ping" }], ...extra };
}

export function chat(key: string, model: string, extra: Record<string, unknown> = {}): Promise<Result> {
  return call("POST", "/v1/chat/completions", { bearer: key, body: chatBody(model, false, extra) });
}

export function openStream(key: string, model: string, signal = AbortSignal.timeout(REQUEST_TIMEOUT_MS)): Promise<Response> {
  return fetch(url("/v1/chat/completions"), {
    method: "POST",
    headers: { authorization: `Bearer ${key}`, "content-type": "application/json", accept: "text/event-stream" },
    body: JSON.stringify(chatBody(model, true, {})),
    signal,
  });
}

export async function streamChat(key: string, model: string): Promise<StreamResult> {
  const res = await openStream(key, model);
  if (!res.headers.get("content-type")?.startsWith("text/event-stream")) {
    const text = await res.text();
    fail5xx("stream chat", res.status, text);
    return { status: res.status, text, done: false, content: "", error: "not an event stream" };
  }
  const result: StreamResult = { status: res.status, text: "", done: false, content: "" };
  try {
    result.text = await res.text();
  } catch (err) {
    result.error = String(err);
  }
  for (const line of result.text.split("\n")) {
    if (!line.startsWith("data:")) continue;
    const data = line.slice(5).trim();
    if (data === "[DONE]") result.done = true;
    else result.content += JSON.parse(data).choices?.[0]?.delta?.content ?? "";
  }
  return result;
}

export function tally(results: { status: number }[]): Record<number, number> {
  const counts: Record<number, number> = {};
  for (const r of results) counts[r.status] = (counts[r.status] ?? 0) + 1;
  return counts;
}

export function errorCodes(results: Result[], status: number): unknown[] {
  return results.filter((r) => r.status === status).map((r) => r.body?.error?.code);
}

export async function listAll(user: User, path: string): Promise<Json[]> {
  const items: Json[] = [];
  let cursor: string | null = null;
  for (let page = 0; page < 20; page++) {
    const query: string = `${path}${path.includes("?") ? "&" : "?"}limit=100${cursor ? `&cursor=${encodeURIComponent(cursor)}` : ""}`;
    const body = must(await call("GET", query, { bearer: user.bearer }), 200, `GET ${path}`);
    items.push(...body.items);
    if (!body.next_cursor) return items;
    cursor = body.next_cursor;
  }
  throw new Error(`GET ${path}: more than 20 pages`);
}

export async function shareUsage(user: User, shareId: string, expected: number): Promise<Json[]> {
  return poll(
    `${expected} resolved usage events on share ${shareId}`,
    () => listAll(user, `/usage?role=borrower&share_id=${shareId}`),
    (events) => events.length >= expected && events.every((e) => e.resolution === "resolved"),
  );
}

export async function getShare(lender: User, shareId: string): Promise<Json> {
  return must(await call("GET", `/shares/${shareId}`, { bearer: lender.bearer }), 200, "get share");
}

// A missing entry reads as zero.
export async function netWith(user: User, counterpartyId: string): Promise<bigint> {
  const summary = must(await call("GET", "/balances", { bearer: user.bearer }), 200, "get balances");
  const entry = summary.entries.find((e: Json) => e.counterparty.type === "user" && e.counterparty.id === counterpartyId);
  return entry ? nano(entry.net) : 0n;
}
