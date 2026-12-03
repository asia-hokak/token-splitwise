// The root package does not depend on the SDK, so its workspace name does not resolve from tests/.
import { ApiError, createClient, streamEvents, unwrap, type ApiClient, type StreamedEvent } from "../../../src/packages/sdk/src/index.ts";

export * from "../../../src/packages/sdk/src/index.ts";

export const BASE = process.env.TS_E2E_BASE_URL?.replace(/\/+$/, "") || undefined;
export const API = `${BASE}/api`;
export const ORIGIN = process.env.TS_E2E_ALLOWED_ORIGIN || "http://localhost:5173";
export const TEST_TIMEOUT_MS = 60_000;
const REQUEST_TIMEOUT_MS = 15_000;
const WAIT_MS = 10_000;

if (!BASE) {
  console.warn("tests/integration/sdk skipped: TS_E2E_BASE_URL is unset; run tests/scripts/e2e-env.sh");
}

export type Sent = {
  authorization: string | null;
  cookie: string | null;
  lastEventId: string | undefined;
  status?: number;
};

export type Wire = {
  fetch: typeof fetch;
  sent: Sent[];
  jar: { cookie?: string };
  drop(): void;
  restore(): void;
};

// Bun's fetch keeps no cookies, so this plays the browser; `sent` holds headers as the SDK set them.
export function wire(opts: { origin?: string; jar?: { cookie?: string } } = {}): Wire {
  const jar = opts.jar ?? {};
  const sent: Sent[] = [];
  const links = new Set<AbortController>();
  let offline: { promise: Promise<void>; resolve(): void } | undefined;

  const send = async (input: RequestInfo | URL, init?: RequestInit): Promise<Response> => {
    const request = new Request(input, init);
    const record: Sent = {
      authorization: request.headers.get("authorization"),
      cookie: request.headers.get("cookie"),
      lastEventId: request.headers.get("last-event-id") ?? undefined,
    };
    sent.push(record);
    await offline?.promise;
    if (jar.cookie) request.headers.set("cookie", jar.cookie);
    if (opts.origin) request.headers.set("origin", opts.origin);
    const link = new AbortController();
    links.add(link);
    const signals = [request.signal, link.signal];
    if (request.headers.get("accept") !== "text/event-stream") signals.push(AbortSignal.timeout(REQUEST_TIMEOUT_MS));
    const response = await fetch(request, { redirect: "manual", signal: AbortSignal.any(signals) });
    record.status = response.status;
    const session = response.headers.getSetCookie().find((c) => c.startsWith("ts_session="));
    if (session) jar.cookie = session.split(";")[0];
    return response;
  };

  return {
    fetch: Object.assign(send, { preconnect: fetch.preconnect }),
    sent,
    jar,
    drop() {
      offline ??= Promise.withResolvers();
      for (const link of links) link.abort();
      links.clear();
    },
    restore() {
      offline?.resolve();
      offline = undefined;
    },
  };
}

type Result<T> = { data?: T; error?: unknown; response: Response };

export async function step<T>(what: string, pending: Promise<Result<T>>): Promise<T> {
  try {
    return await unwrap(pending);
  } catch (error) {
    if (error instanceof ApiError) throw new Error(`${what}: HTTP ${error.status} ${error.code}: ${error.message}`);
    throw error;
  }
}

export async function rejected(pending: Promise<Result<unknown>>): Promise<{ error: ApiError; envelope: unknown }> {
  const result = await pending;
  const error = await unwrap(Promise.resolve(result)).then(
    () => undefined,
    (e: unknown) => e,
  );
  if (!(error instanceof ApiError)) {
    throw new Error(`expected an ApiError, got HTTP ${result.response.status} and ${String(error)}`);
  }
  return { error, envelope: result.error };
}

export type Member = { client: ApiClient; wire: Wire; id: string; handle: string; token: string };

export function bearer(token: string): ApiClient {
  return createClient({ baseUrl: API, auth: { type: "bearer", getToken: () => token } });
}

export function randomHex(bytes = 5): string {
  return Array.from(crypto.getRandomValues(new Uint8Array(bytes)), (b) => b.toString(16).padStart(2, "0")).join("");
}

export async function register(): Promise<Member> {
  const w = wire();
  let token: string | undefined;
  const client = createClient({ baseUrl: API, auth: { type: "bearer", getToken: () => token }, fetch: w.fetch });
  const handle = `sdk_${randomHex()}`;
  const session = await step(
    `register ${handle}`,
    client.POST("/auth/register", {
      body: { handle, display_name: `SDK ${handle}`, password: `pw-${crypto.randomUUID()}`, session_mode: "bearer" },
    }),
  );
  if (!session.token) throw new Error("bearer-mode register returned no token");
  token = session.token;
  return { client, wire: w, id: session.user.id, handle, token };
}

export async function befriend(from: Member, to: Member): Promise<void> {
  const request = await step("send friend request", from.client.POST("/friend-requests", { body: { handle: to.handle } }));
  await step(
    "accept friend request",
    to.client.POST("/friend-requests/{requestId}/{decision}", { params: { path: { requestId: request.id, decision: "accept" } } }),
  );
}

export async function poll<T>(what: string, read: () => T | Promise<T>, done: (value: T) => boolean): Promise<T> {
  const deadline = Date.now() + WAIT_MS;
  for (;;) {
    const value = await read();
    if (done(value)) return value;
    if (Date.now() > deadline) {
      throw new Error(`timed out after ${WAIT_MS} ms waiting for ${what}; last: ${String(JSON.stringify(value, bigints)).slice(0, 1500)}`);
    }
    await Bun.sleep(200);
  }
}

function bigints(_key: string, value: unknown): unknown {
  return typeof value === "bigint" ? `${value}n` : value;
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

export type Listener = {
  events: StreamedEvent[];
  connected(): Promise<void>;
  waitFor(count: number): Promise<void>;
  close(): Promise<void>;
};

export function listen(member: Member, w: Wire, lastEventId?: string): Listener {
  const controller = new AbortController();
  const events: StreamedEvent[] = [];
  let failure: unknown;
  const stream = streamEvents({
    baseUrl: API,
    auth: { type: "bearer", getToken: () => member.token },
    fetch: w.fetch,
    signal: controller.signal,
    lastEventId,
  });
  const ended = (async () => {
    for await (const event of stream) events.push(event);
  })().catch((error: unknown) => {
    failure = error;
  });
  const check = () => {
    if (failure) throw failure;
  };
  return {
    events,
    async connected() {
      await poll("the event stream to open", () => (check(), w.sent.at(-1)?.status), (status) => status === 200);
    },
    async waitFor(count) {
      await poll(`${count} streamed event(s)`, () => (check(), events.length), (n) => n >= count);
    },
    async close() {
      w.restore();
      controller.abort();
      await within(ended, 5_000, "the event stream to end after abort");
    },
  };
}
