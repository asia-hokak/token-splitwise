import { expect, setDefaultTimeout } from "bun:test";
import { readFileSync } from "node:fs";

export const BASE = process.env.TS_E2E_BASE_URL?.replace(/\/+$/, "") || undefined;
const API_PREFIX = "/api";
export const ALLOWED_ORIGIN = process.env.TS_E2E_ALLOWED_ORIGIN || "http://localhost:5173";
export const SESSION_COOKIE = "__Host-ts_session";
const TLS_CA = process.env.TS_E2E_TLS_CA ? readFileSync(process.env.TS_E2E_TLS_CA, "utf8") : undefined;

if (!BASE) console.warn("tests/security skipped: TS_E2E_BASE_URL is unset; run tests/scripts/e2e-env.sh");

// Setup registers several users and password hashing is deliberately slow.
setDefaultTimeout(60_000);
const REQUEST_TIMEOUT_MS = 10_000;

export type Res = {
  method: string;
  path: string;
  status: number;
  headers: Headers;
  text: string;
  // any: untrusted JSON; a wrong shape fails the assertion that reads it.
  body: any;
};

export type CallOptions = {
  token?: string;
  body?: unknown;
  rawBody?: string;
  headers?: Record<string, string>;
  allow5xx?: boolean; // only where the contract names a 5xx (502 UpstreamError)
};

export function call(method: string, path: string, opts: CallOptions = {}): Promise<Res> {
  const atRoot = /^\/(v1|healthz)(\/|\?|$)/.test(path);
  return send(method, atRoot ? path : `${API_PREFIX}${path}`, opts);
}

export function callRoot(method: string, path: string, opts: CallOptions = {}): Promise<Res> {
  return send(method, path, opts);
}

async function send(method: string, path: string, opts: CallOptions): Promise<Res> {
  const headers: Record<string, string> = { ...opts.headers };
  if (opts.token) headers.authorization = `Bearer ${opts.token}`;
  let payload: string | undefined = opts.rawBody;
  if (opts.body !== undefined) {
    payload = JSON.stringify(opts.body);
    headers["content-type"] ??= "application/json";
  }
  const res = await fetch(`${BASE}${path}`, {
    method,
    headers,
    body: payload,
    redirect: "manual",
    signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
    tls: TLS_CA ? { ca: TLS_CA } : undefined,
  });
  // SSE never ends: keep the status and cancel the stream so nothing hangs.
  const isStream = res.headers.get("content-type")?.startsWith("text/event-stream") ?? false;
  if (isStream) await res.body?.cancel();
  const text = isStream ? "" : await res.text();
  let body: unknown = undefined;
  try {
    body = text ? JSON.parse(text) : undefined;
  } catch {
    body = undefined;
  }
  if (res.status >= 500 && !opts.allow5xx) {
    throw new Error(`${method} ${path} returned ${res.status} (no 5xx is acceptable here): ${text}`);
  }
  return { method, path, status: res.status, headers: res.headers, text, body };
}

export function expectStatus(res: Res, ...expected: number[]): void {
  if (!expected.includes(res.status)) {
    throw new Error(`${res.method} ${res.path}: expected ${expected.join(" or ")}, got ${res.status}: ${res.text}`);
  }
}

export function expectNotFound(res: Res): void {
  expectStatus(res, 404);
  expect(errorOf(res).code).toBe("not_found");
}

export function errorOf(res: Res): { status: number; code: unknown; message: unknown } {
  return { status: res.status, code: res.body?.error?.code, message: res.body?.error?.message };
}

export function rand(): string {
  return crypto.randomUUID().replace(/-/g, "").slice(0, 12);
}

export function syntheticCredential(): string {
  return `sec-cred-${crypto.randomUUID()}`;
}

export function inOneDay(): string {
  return new Date(Date.now() + 24 * 3600 * 1000).toISOString();
}

export type User = { id: string; handle: string; password: string; token: string };

export async function registerUser(): Promise<User> {
  const handle = `sec_${rand()}`;
  const password = `pw-${crypto.randomUUID()}`;
  const res = await call("POST", "/auth/register", {
    body: { handle, display_name: handle, password, session_mode: "bearer" },
  });
  expectStatus(res, 201);
  if (typeof res.body?.token !== "string") throw new Error(`bearer register returned no token: ${res.text}`);
  return { id: res.body.user.id, handle, password, token: res.body.token };
}

export async function befriend(from: User, to: User): Promise<void> {
  const sent = await call("POST", "/friend-requests", { token: from.token, body: { handle: to.handle } });
  expectStatus(sent, 201);
  expectStatus(await call("POST", `/friend-requests/${sent.body.id}/accept`, { token: to.token }), 200);
}

export async function createGroup(owner: User, members: User[] = []): Promise<string> {
  const res = await call("POST", "/groups", { token: owner.token, body: { name: `sec group ${rand()}` } });
  expectStatus(res, 201);
  for (const m of members) {
    expectStatus(await call("POST", `/groups/${res.body.id}/members`, { token: owner.token, body: { user_id: m.id } }), 201);
  }
  return res.body.id;
}

export const MODEL = "sec-model";

// Kind openai is never sent to /v1/chat/completions, so no real upstream is reached.
export async function createProvider(owner: User, overrides: Record<string, unknown> = {}): Promise<Record<string, any>> {
  const res = await call("POST", "/providers", {
    token: owner.token,
    body: {
      kind: "openai",
      display_name: `sec provider ${rand()}`,
      credential: syntheticCredential(),
      models: [MODEL],
      visibility: "friends",
      ...overrides,
    },
  });
  expectStatus(res, 201);
  return res.body;
}

export async function createShare(
  lender: User,
  providerId: string,
  grantee: { type: "user" | "group"; id: string },
  overrides: Record<string, unknown> = {},
): Promise<Record<string, any>> {
  const res = await call("POST", "/shares", {
    token: lender.token,
    body: { provider_id: providerId, grantee, approval_mode: "auto", ends_at: inOneDay(), models: [MODEL], ...overrides },
  });
  expectStatus(res, 201);
  return res.body;
}

export async function createApiKey(owner: User): Promise<{ id: string; secret: string }> {
  const res = await call("POST", "/me/api-keys", { token: owner.token, body: { name: `sec key ${rand()}` } });
  expectStatus(res, 201);
  return { id: res.body.id, secret: res.body.secret };
}

// First page only: synthetic users own few objects.
export async function listItems(user: User, path: string): Promise<Record<string, any>[]> {
  const sep = path.includes("?") ? "&" : "?";
  const res = await call("GET", `${path}${sep}limit=100`, { token: user.token });
  expectStatus(res, 200);
  if (!Array.isArray(res.body?.items)) throw new Error(`GET ${path}: no items array: ${res.text}`);
  return res.body.items;
}

export async function listIds(user: User, path: string): Promise<string[]> {
  return (await listItems(user, path)).map((item) => item.id);
}

export function wholeResponse(res: Res): string {
  return `${[...res.headers].map(([k, v]) => `${k}: ${v}`).join("\n")}\n\n${res.text}`;
}

export const RESPONSE_CLASSES = [
  "API 200",
  "API 401",
  "API 404",
  "/v1 200",
  "/v1 401",
  "/healthz",
  "SSE /events",
  "dashboard",
] as const;
export type ResponseClass = (typeof RESPONSE_CLASSES)[number];

export function expectHsts(res: Res): void {
  expect(res.headers.get("strict-transport-security") ?? "").toMatch(/(^|;)\s*max-age=[1-9][0-9]*\s*(;|$)/i);
}

async function sample(pending: Promise<Res>, status: number, contentType = ""): Promise<Res> {
  const res = await pending;
  expectStatus(res, status);
  const actual = res.headers.get("content-type") ?? "";
  if (!actual.startsWith(contentType)) {
    throw new Error(`${res.method} ${res.path}: expected content-type ${contentType}, got ${actual}`);
  }
  return res;
}

export async function sampleResponses(): Promise<Record<ResponseClass, Res>> {
  const user = await registerUser();
  const proxyKey = (await createApiKey(user)).secret;
  const json = "application/json";
  const noDashboard = process.env.TS_E2E_NO_DASHBOARD === "1";
  return {
    "API 200": await sample(call("GET", "/me", { token: user.token }), 200, json),
    "API 401": await sample(call("GET", "/me"), 401, json),
    "API 404": await sample(call("GET", "/does-not-exist", { token: user.token }), 404, json),
    "/v1 200": await sample(call("GET", "/v1/models", { token: proxyKey }), 200, json),
    "/v1 401": await sample(call("GET", "/v1/models"), 401, json),
    "/healthz": await sample(call("GET", "/healthz"), 200, json),
    "SSE /events": await sample(call("GET", "/events", { token: user.token }), 200, "text/event-stream"),
    dashboard: noDashboard
      ? await sample(callRoot("GET", "/borrow"), 404)
      : await sample(callRoot("GET", "/borrow"), 200, "text/html"),
  };
}
