export type MockUsage = {
  prompt_tokens: number; // includes cached_tokens and cache_write_tokens
  completion_tokens: number; // includes reasoning_tokens
  cached_tokens?: number;
  cache_write_tokens?: number; // Anthropic only
  reasoning_tokens?: number;
};

export type Scenario = {
  usage?: MockUsage | null; // null omits usage entirely
  stallAfterChunks?: number; // stream only: then hang, never end, until the client disconnects
  keepAliveMs?: number; // with stallAfterChunks: send KEEP_ALIVE_FRAME this often while stalled
  // Stream only, after this many content chunks: no finish, usage or terminator follows.
  endAfterChunks?: number;
  endAbruptly?: boolean; // with endAfterChunks: drop the connection instead of a clean end of body
  malformedFrameAfterChunks?: number; // stream only: one non-JSON data frame, then the rest as usual
  headerDelayMs?: number; // before any response; a client disconnect ends the wait
  status?: number;
  errorBody?: string; // with status: sent verbatim as application/json, parseable or not
  retryAfter?: number; // with status: sent as the Retry-After header, in seconds
  paddingHeaders?: number[]; // without status: one more response header per entry, `${PADDING_HEADER}-<index>`, with a value that long
  content?: string;
};

export type RecordedRequest = {
  method: string;
  path: string;
  headers: Record<string, string>; // lower-cased names
  body: unknown; // raw text if not JSON
  aborted: boolean;
};

export interface MockUpstream {
  url: string; // no trailing slash
  requests: RecordedRequest[];
  setScenario(model: string, s: Scenario): void;
  // Each stall or abort is delivered to exactly one waiter, oldest first.
  waitForStall(model: string, timeoutMs?: number): Promise<RecordedRequest>;
  waitForAbort(model: string, timeoutMs?: number): Promise<RecordedRequest>;
  close(): Promise<void>;
}

export const DEFAULT_CONTENT = "hello from mock";
export const DEFAULT_USAGE: MockUsage = { prompt_tokens: 10, completion_tokens: 5 };
export const MALFORMED_FRAME = "data: {not json\n\n";
export const KEEP_ALIVE_FRAME = ": keep-alive\n\n";
export const PADDING_HEADER = "x-mock-padding";
const DEFAULT_WAIT_MS = 10_000;

type Api = "openai" | "anthropic";

export async function startMockUpstream(opts: { port?: number } = {}): Promise<MockUpstream> {
  const scenarios = new Map<string, Scenario>();
  const requests: RecordedRequest[] = [];
  const stalls = eventQueue("stall");
  const aborts = eventQueue("abort");
  let closing = false;
  let nextId = 1;

  function scenarioFor(model: string): Scenario {
    return scenarios.get(model) ?? {};
  }

  async function handle(req: Request, server: { timeout(req: Request, seconds: number): void }): Promise<Response> {
    const path = new URL(req.url).pathname;
    const raw = await req.text();
    let body: unknown = null;
    if (raw !== "") {
      try {
        body = JSON.parse(raw);
      } catch {
        body = raw;
      }
    }
    const rec: RecordedRequest = {
      method: req.method,
      path,
      headers: Object.fromEntries(req.headers),
      body,
      aborted: false,
    };
    requests.push(rec);

    const route = path.replace(/^\/v1(?=\/)/, "");
    if (req.method === "GET" && route === "/models") {
      const data = [...scenarios.keys()].map((id) => ({ id, object: "model", created: 0, owned_by: "mock" }));
      return Response.json({ object: "list", data });
    }
    const api: Api | null =
      req.method === "POST" && route === "/chat/completions"
        ? "openai"
        : req.method === "POST" && route === "/messages"
          ? "anthropic"
          : null;
    if (api === null) {
      return Response.json(
        { error: { message: `mock upstream: no route for ${req.method} ${path}`, type: "not_found" } },
        { status: 404 },
      );
    }
    if (!isRecord(body) || typeof body.model !== "string") {
      return Response.json(errorBody(api, "request body must be a JSON object with a string model"), {
        status: 400,
      });
    }

    const model = body.model;
    const s = scenarioFor(model);

    // Only a disconnect before the response completed counts as aborted.
    let finished = false;
    const markAborted = () => {
      if (finished || closing || rec.aborted) return;
      rec.aborted = true;
      aborts.emit(model, rec);
    };
    req.signal.addEventListener("abort", markAborted);

    if (s.headerDelayMs) await delay(s.headerDelayMs, req.signal);
    if (s.status !== undefined) {
      finished = true;
      const init = {
        status: s.status,
        headers: { "content-type": "application/json", ...(s.retryAfter === undefined ? {} : { "retry-after": String(s.retryAfter) }) },
      };
      return new Response(s.errorBody ?? JSON.stringify(errorBody(api, "mock upstream error")), init);
    }

    const usage = s.usage === undefined ? DEFAULT_USAGE : s.usage;
    const content = s.content ?? DEFAULT_CONTENT;
    const id = nextId++;
    const padding = Object.fromEntries((s.paddingHeaders ?? []).map((n, i) => [`${PADDING_HEADER}-${i}`, "x".repeat(n)]));

    if (body.stream !== true) {
      finished = true;
      return Response.json(
        api === "openai" ? openaiCompletion(id, model, content, usage) : anthropicMessage(id, model, content, usage),
        { headers: padding },
      );
    }

    const { frames, preamble } =
      api === "openai"
        ? openaiFrames(id, model, content, usage, includeUsage(body))
        : anthropicFrames(id, model, content, usage);
    const contentChunks = splitContent(content).length;
    const afterChunks = (n: number | undefined) => (n === undefined ? null : preamble + Math.min(n, contentChunks));
    const malformedAt = afterChunks(s.malformedFrameAfterChunks);
    if (malformedAt !== null) frames.splice(malformedAt, 0, MALFORMED_FRAME);
    const endAt = afterChunks(s.endAfterChunks);
    const sent = endAt === null ? frames : frames.slice(0, endAt);
    return sseResponse(sent, { stallAt: afterChunks(s.stallAfterChunks), keepAliveMs: s.keepAliveMs, headers: padding }, {
      onStall: () => stalls.emit(model, rec),
      onCancel: markAborted,
      onDone: () => {
        finished = true;
        // Bun closes a timed-out connection without ending the chunked body: an abrupt drop.
        if (s.endAbruptly) {
          server.timeout(req, 1);
          return false;
        }
        return true;
      },
    });
  }

  const server = Bun.serve({
    hostname: "127.0.0.1",
    port: opts.port ?? 0,
    // Bun's default 10 s idle timeout would cut a deliberately stalled stream.
    idleTimeout: 0,
    fetch: handle,
  });

  return {
    url: `http://127.0.0.1:${server.port}`,
    requests,
    setScenario(model, s) {
      scenarios.set(model, checkScenario(s));
    },
    waitForStall: (model, timeoutMs = DEFAULT_WAIT_MS) => stalls.wait(model, timeoutMs),
    waitForAbort: (model, timeoutMs = DEFAULT_WAIT_MS) => aborts.wait(model, timeoutMs),
    async close() {
      closing = true;
      stalls.close();
      aborts.close();
      await server.stop(true);
    },
  };
}

const SHARED_KEY = Symbol.for("token-splitwise.tests.sharedMockUpstream");

// One instance per process on the harness-allowed port: use a model name unique to your file.
export function sharedMockUpstream(): Promise<MockUpstream> {
  const g = globalThis as { [SHARED_KEY]?: Promise<MockUpstream> };
  const existing = g[SHARED_KEY];
  if (existing) return existing;

  const raw = process.env.TS_E2E_MOCK_PORT;
  const port = Number(raw);
  if (raw === undefined || !/^\d+$/.test(raw) || port < 1 || port > 65535) {
    return Promise.reject(
      new Error(
        `sharedMockUpstream: TS_E2E_MOCK_PORT must be a port number 1-65535 (got ${JSON.stringify(raw)}); ` +
          "run the tests through tests/scripts/e2e-env.sh",
      ),
    );
  }
  const started = startMockUpstream({ port }).then((mock) => ({
    ...mock,
    close: () => Promise.reject(new Error("sharedMockUpstream: the shared mock is process-wide; do not close it")),
  }));
  g[SHARED_KEY] = started;
  // A failed bind is not memoized, so a later call can retry.
  started.catch(() => {
    if (g[SHARED_KEY] === started) delete g[SHARED_KEY];
  });
  return started;
}

type Waiter = {
  model: string;
  resolve: (r: RecordedRequest) => void;
  reject: (e: Error) => void;
  timer: ReturnType<typeof setTimeout>;
};

function eventQueue(kind: string) {
  const pending: { model: string; rec: RecordedRequest }[] = [];
  const waiters: Waiter[] = [];
  return {
    emit(model: string, rec: RecordedRequest) {
      const i = waiters.findIndex((w) => w.model === model);
      if (i === -1) {
        pending.push({ model, rec });
        return;
      }
      const [w] = waiters.splice(i, 1);
      clearTimeout(w.timer);
      w.resolve(rec);
    },
    wait(model: string, timeoutMs: number): Promise<RecordedRequest> {
      const i = pending.findIndex((p) => p.model === model);
      if (i !== -1) return Promise.resolve(pending.splice(i, 1)[0].rec);
      return new Promise((resolve, reject) => {
        const w: Waiter = {
          model,
          resolve,
          reject,
          timer: setTimeout(() => {
            waiters.splice(waiters.indexOf(w), 1);
            reject(new Error(`mock upstream: no ${kind} for model "${model}" within ${timeoutMs} ms`));
          }, timeoutMs),
        };
        waiters.push(w);
      });
    },
    close() {
      for (const w of waiters.splice(0)) {
        clearTimeout(w.timer);
        w.reject(new Error(`mock upstream closed while waiting for a ${kind} for model "${w.model}"`));
      }
    },
  };
}

function delay(ms: number, signal: AbortSignal): Promise<void> {
  return new Promise((resolve) => {
    // unref: a long delay must not keep the test process alive after close().
    const timer = setTimeout(resolve, ms).unref();
    signal.addEventListener("abort", () => {
      clearTimeout(timer);
      resolve();
    });
  });
}

function isRecord(v: unknown): v is Record<string, unknown> {
  return typeof v === "object" && v !== null && !Array.isArray(v);
}

function isCount(v: unknown): v is number {
  return Number.isInteger(v) && (v as number) >= 0;
}

function checkScenario(s: Scenario): Scenario {
  const fail = (why: string) => {
    throw new TypeError(`mock upstream scenario: ${why}`);
  };
  if (s.status !== undefined && !(Number.isInteger(s.status) && s.status >= 400 && s.status <= 599)) {
    fail(`status must be an integer 400-599, got ${s.status}`);
  }
  for (const k of ["stallAfterChunks", "endAfterChunks", "malformedFrameAfterChunks", "headerDelayMs", "retryAfter"] as const) {
    if (s[k] !== undefined && !isCount(s[k])) fail(`${k} must be a non-negative integer, got ${s[k]}`);
  }
  const streamFaults = (["stallAfterChunks", "endAfterChunks", "malformedFrameAfterChunks"] as const).filter(
    (k) => s[k] !== undefined,
  );
  if (streamFaults.length > 1) fail(`at most one of ${streamFaults.join(", ")} may be set`);
  if (s.endAbruptly !== undefined && s.endAfterChunks === undefined) fail("endAbruptly needs endAfterChunks");
  if (s.keepAliveMs !== undefined && !(isCount(s.keepAliveMs) && s.keepAliveMs > 0)) fail(`keepAliveMs must be a positive integer, got ${s.keepAliveMs}`);
  if (s.keepAliveMs !== undefined && s.stallAfterChunks === undefined) fail("keepAliveMs needs stallAfterChunks");
  if (s.errorBody !== undefined && s.status === undefined) fail("errorBody needs status");
  if (s.retryAfter !== undefined && s.status === undefined) fail("retryAfter needs status");
  if (s.paddingHeaders !== undefined && !s.paddingHeaders.every(isCount)) fail("paddingHeaders must be non-negative integers");
  if (s.paddingHeaders !== undefined && s.status !== undefined) fail("paddingHeaders cannot be combined with status");
  const u = s.usage;
  if (u) {
    for (const k of ["prompt_tokens", "completion_tokens", "cached_tokens", "cache_write_tokens", "reasoning_tokens"] as const) {
      if (u[k] !== undefined && !isCount(u[k])) fail(`usage.${k} must be a non-negative integer, got ${u[k]}`);
    }
    if ((u.cached_tokens ?? 0) + (u.cache_write_tokens ?? 0) > u.prompt_tokens) {
      fail("usage.prompt_tokens must include cached_tokens and cache_write_tokens");
    }
    if ((u.reasoning_tokens ?? 0) > u.completion_tokens) fail("usage.completion_tokens must include reasoning_tokens");
  }
  return { ...s };
}

function errorBody(api: Api, message: string) {
  return api === "openai"
    ? { error: { message, type: "mock_error", param: null, code: null } }
    : { type: "error", error: { type: "mock_error", message } };
}

function includeUsage(body: Record<string, unknown>): boolean {
  return isRecord(body.stream_options) && body.stream_options.include_usage === true;
}

function splitContent(content: string): string[] {
  return content.split(/(?=\s)/).filter((p) => p !== "");
}

function openaiUsage(u: MockUsage) {
  return {
    prompt_tokens: u.prompt_tokens,
    completion_tokens: u.completion_tokens,
    total_tokens: u.prompt_tokens + u.completion_tokens,
    prompt_tokens_details: { cached_tokens: u.cached_tokens ?? 0 },
    completion_tokens_details: { reasoning_tokens: u.reasoning_tokens ?? 0 },
  };
}

// Anthropic input_tokens excludes cache reads and writes.
function anthropicUsage(u: MockUsage) {
  const cacheRead = u.cached_tokens ?? 0;
  const cacheWrite = u.cache_write_tokens ?? 0;
  return {
    input_tokens: u.prompt_tokens - cacheRead - cacheWrite,
    output_tokens: u.completion_tokens,
    cache_read_input_tokens: cacheRead,
    cache_creation_input_tokens: cacheWrite,
  };
}

const CREATED = 1_700_000_000;

function openaiCompletion(id: number, model: string, content: string, usage: MockUsage | null) {
  return {
    id: `chatcmpl-mock-${id}`,
    object: "chat.completion",
    created: CREATED,
    model,
    choices: [{ index: 0, message: { role: "assistant", content }, finish_reason: "stop" }],
    ...(usage ? { usage: openaiUsage(usage) } : {}),
  };
}

function anthropicMessage(id: number, model: string, content: string, usage: MockUsage | null) {
  return {
    id: `msg_mock_${id}`,
    type: "message",
    role: "assistant",
    model,
    content: [{ type: "text", text: content }],
    stop_reason: "end_turn",
    stop_sequence: null,
    ...(usage ? { usage: anthropicUsage(usage) } : {}),
  };
}

const data = (payload: unknown) => `data: ${JSON.stringify(payload)}\n\n`;
const event = (name: string, payload: unknown) => `event: ${name}\ndata: ${JSON.stringify(payload)}\n\n`;

// stallAfterChunks counts content chunks after the preamble frames.
type Frames = { frames: string[]; preamble: number };

function openaiFrames(id: number, model: string, content: string, usage: MockUsage | null, withUsage: boolean): Frames {
  // As OpenAI: usage is sent only when the client asked for it with stream_options.include_usage.
  const chunk = (choices: unknown[], extra: Record<string, unknown> = withUsage ? { usage: null } : {}) =>
    data({ id: `chatcmpl-mock-${id}`, object: "chat.completion.chunk", created: CREATED, model, choices, ...extra });
  const frames = [chunk([{ index: 0, delta: { role: "assistant", content: "" }, finish_reason: null }])];
  for (const piece of splitContent(content)) {
    frames.push(chunk([{ index: 0, delta: { content: piece }, finish_reason: null }]));
  }
  frames.push(chunk([{ index: 0, delta: {}, finish_reason: "stop" }]));
  if (withUsage && usage) frames.push(chunk([], { usage: openaiUsage(usage) }));
  frames.push("data: [DONE]\n\n");
  return { frames, preamble: 1 };
}

function anthropicFrames(id: number, model: string, content: string, usage: MockUsage | null): Frames {
  const startUsage = usage ? { usage: { ...anthropicUsage(usage), output_tokens: 1 } } : {};
  const frames = [
    event("message_start", {
      type: "message_start",
      message: {
        id: `msg_mock_${id}`,
        type: "message",
        role: "assistant",
        model,
        content: [],
        stop_reason: null,
        stop_sequence: null,
        ...startUsage,
      },
    }),
    event("content_block_start", { type: "content_block_start", index: 0, content_block: { type: "text", text: "" } }),
  ];
  for (const piece of splitContent(content)) {
    frames.push(
      event("content_block_delta", { type: "content_block_delta", index: 0, delta: { type: "text_delta", text: piece } }),
    );
  }
  frames.push(
    event("content_block_stop", { type: "content_block_stop", index: 0 }),
    event("message_delta", {
      type: "message_delta",
      delta: { stop_reason: "end_turn", stop_sequence: null },
      ...(usage ? { usage: { output_tokens: usage.completion_tokens } } : {}),
    }),
    event("message_stop", { type: "message_stop" }),
  );
  return { frames, preamble: 2 };
}

function sseResponse(
  frames: string[],
  opts: { stallAt: number | null; keepAliveMs?: number; headers: Record<string, string> },
  // onDone returns false to leave the stream open after the last frame.
  hooks: { onStall(): void; onCancel(): void; onDone(): boolean },
): Response {
  const encoder = new TextEncoder();
  let next = 0;
  let release: (() => void) | undefined;
  let keepAlive: ReturnType<typeof setInterval> | undefined;
  // Pending until cancel, so pull is not called again and the stream stays open.
  const hold = () =>
    new Promise<void>((r) => {
      release = r;
    });
  const stream = new ReadableStream<Uint8Array>({
    pull(controller) {
      if (next === opts.stallAt) {
        hooks.onStall();
        if (opts.keepAliveMs !== undefined) {
          const frame = encoder.encode(KEEP_ALIVE_FRAME);
          keepAlive = setInterval(() => {
            try {
              controller.enqueue(frame);
            } catch {
              clearInterval(keepAlive); // the stream was torn down without a cancel
            }
          }, opts.keepAliveMs).unref();
        }
        return hold();
      }
      if (next === frames.length) return hold();
      controller.enqueue(encoder.encode(frames[next++]));
      if (next === frames.length && hooks.onDone()) controller.close();
    },
    cancel() {
      clearInterval(keepAlive);
      hooks.onCancel();
      release?.();
    },
  });
  return new Response(stream, {
    headers: { ...opts.headers, "content-type": "text/event-stream", "cache-control": "no-cache" },
  });
}
