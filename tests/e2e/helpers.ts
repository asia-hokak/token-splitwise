import { expect } from "bun:test";
import { type MockUpstream, type MockUsage, sharedMockUpstream } from "../mocks/upstream";

export const BASE = process.env.TS_E2E_BASE_URL?.replace(/\/+$/, "");
export const ORIGIN = process.env.TS_E2E_ALLOWED_ORIGIN ?? "http://localhost:5173";
export const SESSION_COOKIE = "__Host-ts_session";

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
// Notifications may be written after the response, so an absence is only checked after this wait.
export const QUIET_MS = 1_000;

// Must match tests/fixtures/rate-card.sql; only PRICED_MODEL is on the card.
export const PRICED_MODEL = "ts-mock-priced";
export const UNPRICED_MODEL = "ts-mock-unpriced";
// nano-USD per token: input 1000, output 2000, cache_read 500, cache_write 1250, reasoning 2000.
export const RATE_CARD = { source: "synthetic-test-fixture", version: "synthetic-v1" } as const;
export const INPUT_TOKEN_NANO = 1_000n;
export const OUTPUT_TOKEN_NANO = 2_000n;
export const PRICED_USAGE: MockUsage = { prompt_tokens: 10, completion_tokens: 0 };
export const PRICED_COST = BigInt(PRICED_USAGE.prompt_tokens) * INPUT_TOKEN_NANO;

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
export const mockUpstream = sharedMockUpstream;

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
    headers.cookie = `${SESSION_COOKIE}=${opts.session.cookie}`;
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

export function sessionCookie(res: HttpResult) {
  const raw = res.headers.getSetCookie().find((c) => c.startsWith(`${SESSION_COOKIE}=`));
  if (!raw) return undefined;
  const [pair, ...attrs] = raw.split(";").map((part) => part.trim());
  return { value: pair!.slice(SESSION_COOKIE.length + 1), attrs: attrs.map((a) => a.toLowerCase()) };
}

export async function meStatus(session: Session): Promise<number> {
  return (await call("GET", "/me", { session })).status;
}

export function timeoutSetting(name: string, contractDefaultS: number): number {
  const raw = process.env[name];
  if (raw === undefined) return contractDefaultS * 1000;
  if (!/^[1-9][0-9]*$/.test(raw)) throw new Error(`${name} must be a positive integer of seconds, got ${JSON.stringify(raw)}`);
  return Number(raw) * 1000;
}

export async function poll<T>(what: string, read: () => T | Promise<T>, done: (v: T) => boolean, timeoutMs = POLL_TIMEOUT_MS): Promise<T> {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    const value = await read();
    if (done(value)) return value;
    if (Date.now() > deadline) {
      const last = String(JSON.stringify(value, (_, v) => (typeof v === "bigint" ? `${v}n` : v))).slice(0, 1500);
      throw new Error(`timed out after ${timeoutMs} ms waiting for ${what}; last: ${last}`);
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

export async function displayName(user: User): Promise<string> {
  return must(await call("GET", "/me", { session: user.session }), 200, "get me").display_name;
}

export async function sendFriendRequest(from: User, to: User): Promise<Json> {
  return must(await call("POST", "/friend-requests", { session: from.session, body: { handle: to.handle } }), 201, "send friend request");
}

export async function befriend(from: User, to: User): Promise<Json> {
  const request = await sendFriendRequest(from, to);
  return must(await call("POST", `/friend-requests/${request.id}/accept`, { session: to.session }), 200, "accept friend request");
}

export async function addMember(owner: User, groupId: string, member: User): Promise<void> {
  must(await call("POST", `/groups/${groupId}/members`, { session: owner.session, body: { user_id: member.id } }), 201, "add member");
}

export async function createGroup(owner: User, members: User[], name: string): Promise<Json> {
  const group = must(await call("POST", "/groups", { session: owner.session, body: { name } }), 201, "create group");
  for (const member of members) await addMember(owner, group.id, member);
  return group;
}

export type Lent = { provider: Json; credential: string };

// A unique credential per provider lets tests count that provider's upstream calls.
export async function createMockProvider(owner: User, models: string[], fields: Json = {}): Promise<Lent> {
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
      ...fields,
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
  starts_at?: string;
  ends_at?: string;
  request_limit?: number;
  usd_limit?: ReturnType<typeof usd>;
  max_output_tokens?: number;
};

export async function createShare(
  lender: User,
  providerId: string,
  grantee: User | { groupId: string },
  terms: ShareTerms,
  approvalMode: "auto" | "ask" = "auto",
): Promise<Json> {
  return must(
    await call("POST", "/shares", {
      session: lender.session,
      headers: { "idempotency-key": crypto.randomUUID() },
      body: {
        provider_id: providerId,
        grantee: "groupId" in grantee ? { type: "group", id: grantee.groupId } : { type: "user", id: grantee.id },
        approval_mode: approvalMode,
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
  const [lender, borrower] = [await newUser(), await newUser()];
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

function chatBody(model: string, stream = false, maxTokens?: number) {
  return { model, stream, ...(maxTokens === undefined ? {} : { max_tokens: maxTokens }), messages: [{ role: "user", content: "e2e ping" }] };
}

export async function chat(key: string, model: string): Promise<HttpResult> {
  return call("POST", "/v1/chat/completions", { key, body: chatBody(model) });
}

export async function openStream(key: string, model: string, signal: AbortSignal, maxTokens?: number): Promise<Response> {
  return fetch(url("/v1/chat/completions"), {
    method: "POST",
    headers: { authorization: `Bearer ${key}`, "content-type": "application/json", accept: "text/event-stream" },
    body: JSON.stringify(chatBody(model, true, maxTokens)),
    signal,
  });
}

const PROBE_MAX_TOKENS = 5;
const PROBE_DELTAS = 2;
// A measured reservation only holds for requests with these share terms and the probe's request body.
export const PROBE_TERMS: ShareTerms = { models: [PRICED_MODEL], max_output_tokens: PROBE_MAX_TOKENS };

export function openProbeStream(key: string, shareId: string, signal: AbortSignal): Promise<Response> {
  return openStream(key, `${shareId}/${PRICED_MODEL}`, signal, PROBE_MAX_TOKENS);
}

async function readContentDeltas(body: ReadableStream<Uint8Array>, count: number): Promise<void> {
  const reader = body.getReader();
  const decoder = new TextDecoder();
  let deltas = 0;
  let buffer = "";
  while (deltas < count) {
    const { value, done } = await reader.read();
    if (done) throw new Error(`stream ended after ${deltas} content deltas`);
    buffer += decoder.decode(value, { stream: true });
    const lines = buffer.split("\n");
    buffer = lines.pop() ?? "";
    for (const line of lines) {
      if (!line.startsWith("data:")) continue;
      if (JSON.parse(line.slice(5)).choices?.[0]?.delta?.content) deltas++;
    }
  }
}

export async function abandonStream(p: Pair, share: Json, whileInFlight?: () => Promise<void>): Promise<{ event: Json; spent: bigint }> {
  const mock = await mockUpstream();
  const seen = await usageIds(p.borrower);
  const controller = new AbortController();
  try {
    const res = await openProbeStream(p.borrower.key, share.id, controller.signal);
    if (res.status !== 200 || !res.body) throw new Error(`stream via ${share.id}: expected HTTP 200, got ${res.status}: ${await res.text()}`);
    await within(readContentDeltas(res.body, PROBE_DELTAS), 10_000, `${PROBE_DELTAS} content deltas`);
    await mock.waitForStall(PRICED_MODEL, 10_000);
    await whileInFlight?.();
  } finally {
    controller.abort();
  }
  const event = await newUsageEvent(p.borrower, seen);
  // The shared mock queues upstream aborts per model; take ours so later files waiting on PRICED_MODEL get their own.
  await mock.waitForAbort(PRICED_MODEL, 2_000).catch(() => undefined);
  return { event, spent: await spentOf(p.lender, share.id) };
}

export function sendShareRequest(borrower: User, providerId: string, terms: Json, groupId?: string): Promise<HttpResult> {
  return call("POST", "/share-requests", {
    session: borrower.session,
    headers: { "idempotency-key": crypto.randomUUID() },
    body: { provider_id: providerId, group_id: groupId, terms },
  });
}

export async function getShare(user: User, shareId: string): Promise<Json> {
  return must(await call("GET", `/shares/${shareId}`, { session: user.session }), 200, "get share");
}

export async function spentOf(lender: User, shareId: string): Promise<bigint> {
  return nano((await getShare(lender, shareId)).spent);
}

export async function borrowRows(user: User, providerId: string): Promise<{ usable: boolean; shareId?: string }[]> {
  return (await listed(user, "/borrow")).filter((b) => b.provider.id === providerId).map((b) => ({ usable: b.usable, shareId: b.share?.id }));
}

export async function borrowableRemaining(borrower: User, shareId: string): Promise<Json> {
  const items = await listed(borrower, "/borrow");
  const entry = items.find((b: Json) => b.share?.id === shareId);
  if (!entry?.remaining) throw new Error(`GET /borrow has no remaining for share ${shareId}: ${JSON.stringify(entry)}`);
  return entry.remaining;
}

// Contract: an abandoned stream keeps its whole reservation counted, so the probe share's spent is one reservation.
export async function probeReservation(p: Pair): Promise<{ lent: Lent & { share: Json }; event: Json; spent: bigint }> {
  const mock = await mockUpstream();
  mock.setScenario(PRICED_MODEL, { stallAfterChunks: PROBE_DELTAS });
  const lent = await lend(p, [PRICED_MODEL], { ...PROBE_TERMS, usd_limit: usd(1_000_000_000n) });
  return { lent, ...(await abandonStream(p, lent.share)) };
}

export type Frame = { id?: string; data: string };

export async function pumpFrames(body: ReadableStream<Uint8Array>, frames: Frame[]): Promise<void> {
  const reader = body.getReader();
  const decoder = new TextDecoder();
  let buffer = "";
  for (;;) {
    const { value, done } = await reader.read();
    if (done) return;
    buffer += decoder.decode(value, { stream: true }).replace(/\r\n/g, "\n");
    for (let end = buffer.indexOf("\n\n"); end >= 0; end = buffer.indexOf("\n\n")) {
      const frame: Frame = { data: "" };
      const data: string[] = [];
      for (const line of buffer.slice(0, end).split("\n")) {
        if (line.startsWith("id:")) frame.id = line.slice(3).trim();
        else if (line.startsWith("data:")) data.push(line.slice(5).trimStart());
      }
      buffer = buffer.slice(end + 2);
      if (data.length) frames.push({ ...frame, data: data.join("\n") });
    }
  }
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

const STOP_TYPES: Record<string, string> = {
  share_revoked: "permission_denied",
  share_expired: "permission_denied",
  limit_exhausted: "insufficient_quota",
};

export function expectStreamError(stream: StreamResult, code: string): void {
  const { error } = JSON.parse(stream.data.at(-1) ?? "{}");
  expect(error).toMatchObject({ message: expect.stringMatching(/\S/), type: STOP_TYPES[code] ?? code, code });
  expect(stream.done).toBe(false);
}

export async function stalledStream(user: User, shareId: string, model: string, controller: AbortController) {
  const mock = await mockUpstream();
  mock.setScenario(model, { stallAfterChunks: 1 });
  const res = await openStream(user.key, `${shareId}/${model}`, controller.signal);
  if (res.status !== 200) throw new Error(`stream as ${user.handle} on ${model}: expected HTTP 200, got ${res.status}: ${await res.text()}`);
  const upstream = await mock.waitForStall(model, 10_000);
  let ended = false;
  const result = readSSE(res).finally(() => {
    ended = true;
  });
  return { upstream, result, ended: () => ended };
}

export function streamedText(stream: StreamResult): string {
  return stream.data.map((d) => JSON.parse(d).choices?.[0]?.delta?.content ?? "").join("");
}

export async function usageEvents(user: User): Promise<Json[]> {
  return listed(user, "/usage?role=borrower");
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

export async function borrowPriced(borrower: User, shareId: string, usage: MockUsage, model = PRICED_MODEL): Promise<Json> {
  (await mockUpstream()).setScenario(model, { usage });
  const seen = await usageIds(borrower);
  must(await chat(borrower.key, `${shareId}/${model}`), 200, `chat via ${shareId}`);
  return resolvedUsageEvent(borrower, seen, model);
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

export function firstPage(path: string): string {
  return `${path}${path.includes("?") ? "&" : "?"}limit=100`;
}

export async function listed(user: { session: Session }, path: string): Promise<Json[]> {
  return must(await call("GET", firstPage(path), { session: user.session }), 200, `GET ${path}`).items;
}

export async function balances(user: User): Promise<Json> {
  return must(await call("GET", "/balances", { session: user.session }), 200, "get balances");
}

export function netWith(summary: Json, counterpartyId: string, type: "user" | "group" = "user"): bigint {
  const entry = summary.entries.find((e: Json) => e.counterparty.type === type && e.counterparty.id === counterpartyId);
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
  const expenses = await listed(user, "/expenses");
  expect(expenses.filter((e: Json) => e.usage_event_id === ev.id)).toEqual([]);
}

export function expectRejected(res: HttpResult, status: number, code?: string): void {
  expect(res.status).toBe(status);
  if (code) expect(res.body?.error?.code).toBe(code);
}

export function expectFinal(res: HttpResult, status: number, code?: string): void {
  expectRejected(res, status, code);
  expect(res.headers.get("x-should-retry")).toBe("false");
}
