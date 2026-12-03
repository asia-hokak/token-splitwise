import { afterEach, beforeEach, expect, test } from "bun:test";
import {
  DEFAULT_CONTENT,
  KEEP_ALIVE_FRAME,
  MALFORMED_FRAME,
  type MockUpstream,
  PADDING_HEADER,
  type Scenario,
  startMockUpstream,
} from "./upstream";

let mock: MockUpstream;
beforeEach(async () => {
  mock = await startMockUpstream();
});
afterEach(async () => {
  await mock.close();
});

function post(path: string, body: unknown, headers: Record<string, string> = {}, signal?: AbortSignal) {
  return fetch(mock.url + path, {
    method: "POST",
    headers: { "content-type": "application/json", ...headers },
    body: JSON.stringify(body),
    signal,
  });
}

function parseSse(text: string): { event?: string; data: string }[] {
  return text
    .split("\n\n")
    .filter((f) => f.trim() !== "")
    .map((frame) => {
      const lines = frame.split("\n");
      return {
        event: lines.find((l) => l.startsWith("event: "))?.slice(7),
        data: lines.find((l) => l.startsWith("data: "))?.slice(6) ?? "",
      };
    });
}

const usage = { prompt_tokens: 100, completion_tokens: 40, cached_tokens: 30, cache_write_tokens: 20, reasoning_tokens: 10 };

test("OpenAI non-stream returns usage with totals, cached and reasoning details", async () => {
  mock.setScenario("m", { usage });
  const res = await post("/v1/chat/completions", { model: "m", messages: [] });
  const body = await res.json();
  expect(res.status).toBe(200);
  expect(body.object).toBe("chat.completion");
  expect(body.choices[0].message.content).toBe(DEFAULT_CONTENT);
  expect(body.usage).toEqual({
    prompt_tokens: 100,
    completion_tokens: 40,
    total_tokens: 140,
    prompt_tokens_details: { cached_tokens: 30 },
    completion_tokens_details: { reasoning_tokens: 10 },
  });
});

test("OpenAI stream sends a usage chunk before [DONE] when include_usage is true", async () => {
  mock.setScenario("m", { usage, content: "a b c" });
  const res = await post("/v1/chat/completions", {
    model: "m",
    messages: [],
    stream: true,
    stream_options: { include_usage: true },
  });
  expect(res.headers.get("content-type")).toBe("text/event-stream");
  const frames = parseSse(await res.text()).map((f) => f.data);
  expect(frames.at(-1)).toBe("[DONE]");
  const chunks = frames.slice(0, -1).map((d) => JSON.parse(d));
  const last = chunks.at(-1);
  expect(last.choices).toEqual([]);
  expect(last.usage.prompt_tokens).toBe(100);
  expect(chunks.map((c) => c.choices[0]?.delta?.content ?? "").join("")).toBe("a b c");
});

test("OpenAI stream sends no usage when include_usage is absent", async () => {
  mock.setScenario("m", { usage });
  const res = await post("/v1/chat/completions", { model: "m", messages: [], stream: true });
  const frames = parseSse(await res.text()).map((f) => f.data);
  expect(frames.at(-1)).toBe("[DONE]");
  const chunks = frames.slice(0, -1).map((d) => JSON.parse(d));
  expect(chunks.length).toBeGreaterThan(2);
  expect(chunks.some((c) => "usage" in c)).toBe(false);
});

test("Anthropic non-stream input_tokens excludes cache reads and writes", async () => {
  mock.setScenario("m", { usage });
  const res = await post("/v1/messages", { model: "m", max_tokens: 10, messages: [] });
  const body = await res.json();
  expect(body.type).toBe("message");
  expect(body.usage).toEqual({
    input_tokens: 50,
    output_tokens: 40,
    cache_read_input_tokens: 30,
    cache_creation_input_tokens: 20,
  });
});

test("Anthropic stream follows the Messages event sequence with usage at start and delta", async () => {
  mock.setScenario("m", { usage, content: "x y" });
  const res = await post("/v1/messages", { model: "m", max_tokens: 10, messages: [], stream: true });
  const events = parseSse(await res.text());
  expect(events.map((e) => e.event)).toEqual([
    "message_start",
    "content_block_start",
    "content_block_delta",
    "content_block_delta",
    "content_block_stop",
    "message_delta",
    "message_stop",
  ]);
  expect(JSON.parse(events[0].data).message.usage).toEqual({
    input_tokens: 50,
    output_tokens: 1,
    cache_read_input_tokens: 30,
    cache_creation_input_tokens: 20,
  });
  expect(JSON.parse(events[5].data).usage).toEqual({ output_tokens: 40 });
});

test("usage null omits usage from an OpenAI completion", async () => {
  mock.setScenario("m", { usage: null });
  const body = await (await post("/v1/chat/completions", { model: "m", messages: [] })).json();
  expect(body.choices[0].message.content).toBe(DEFAULT_CONTENT);
  expect("usage" in body).toBe(false);
});

test("usage null omits usage from every Anthropic stream event", async () => {
  mock.setScenario("m", { usage: null });
  const res = await post("/v1/messages", { model: "m", max_tokens: 10, messages: [], stream: true });
  const events = parseSse(await res.text());
  expect(events.at(-1)?.event).toBe("message_stop");
  expect(events.filter((e) => e.data.includes('"usage"'))).toEqual([]);
});

test("client abort during a stall marks the request aborted and resolves waitForAbort", async () => {
  mock.setScenario("m", { stallAfterChunks: 1, content: "one two three" });
  const ac = new AbortController();
  const streamRes = await fetch(`${mock.url}/v1/chat/completions`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ model: "m", messages: [], stream: true }),
    signal: ac.signal,
  });
  const reader = streamRes.body!.getReader();
  const decoder = new TextDecoder();
  let received = "";
  while (!received.includes('"one"')) {
    const { value, done } = await reader.read();
    if (done) throw new Error("stream ended before the first content chunk");
    received += decoder.decode(value);
  }
  const stalled = await mock.waitForStall("m");
  expect(stalled.aborted).toBe(false);

  const more = await Promise.race([reader.read(), Bun.sleep(300).then(() => "silent")]);
  expect(more).toBe("silent");
  expect(received).not.toContain("two");

  ac.abort();
  const aborted = await mock.waitForAbort("m", 5_000);
  expect(aborted).toBe(stalled);
  expect(aborted.aborted).toBe(true);
});

test("keepAliveMs sends keep-alive frames while stalled, and nothing else, until the client aborts", async () => {
  mock.setScenario("m", { stallAfterChunks: 1, keepAliveMs: 50, content: "one two three" });
  const ac = new AbortController();
  const res = await post("/v1/chat/completions", { model: "m", messages: [], stream: true }, {}, ac.signal);
  const reader = res.body!.getReader();
  const decoder = new TextDecoder();
  let received = "";
  while (received.split(KEEP_ALIVE_FRAME).length < 4) {
    const { value, done } = await reader.read();
    if (done) throw new Error("stream ended while stalled");
    received += decoder.decode(value);
  }
  expect(received).toContain('"one"');
  expect(received).not.toContain("two");
  expect(received.slice(received.indexOf(KEEP_ALIVE_FRAME)).replaceAll(KEEP_ALIVE_FRAME, "")).toBe("");

  ac.abort();
  expect((await mock.waitForAbort("m", 5_000)).aborted).toBe(true);
});

test("forced status returns that status with an error body", async () => {
  mock.setScenario("m", { status: 503 });
  const res = await post("/v1/chat/completions", { model: "m", messages: [] });
  expect(res.status).toBe(503);
  const body = await res.json();
  expect(typeof body.error.message).toBe("string");
  expect("choices" in body).toBe(false);
});

test("errorBody is sent verbatim with the forced status", async () => {
  mock.setScenario("m", { status: 502, errorBody: "<html>bad gateway</html>" });
  const res = await post("/v1/chat/completions", { model: "m", messages: [] });
  expect(res.status).toBe(502);
  expect(await res.text()).toBe("<html>bad gateway</html>");
});

test("retryAfter is sent as the Retry-After header with the forced status", async () => {
  mock.setScenario("m", { status: 429, retryAfter: 7 });
  const res = await post("/v1/chat/completions", { model: "m", messages: [] });
  expect(res.status).toBe(429);
  expect(res.headers.get("retry-after")).toBe("7");
  expect(typeof (await res.json()).error.message).toBe("string");
});

test.each([false, true])("paddingHeaders adds one header of each length to a success response (stream %p)", async (stream) => {
  mock.setScenario("m", { paddingHeaders: [70_000, 3] });
  const res = await post("/v1/chat/completions", { model: "m", messages: [], stream });
  expect(res.status).toBe(200);
  expect(res.headers.get(`${PADDING_HEADER}-0`)).toBe("x".repeat(70_000));
  expect(res.headers.get(`${PADDING_HEADER}-1`)).toBe("xxx");
  expect(await res.text()).toContain(stream ? "[DONE]" : DEFAULT_CONTENT);
});

test("headerDelayMs holds the response headers for that long", async () => {
  mock.setScenario("m", { headerDelayMs: 300 });
  const started = performance.now();
  const res = await post("/v1/chat/completions", { model: "m", messages: [] });
  expect(performance.now() - started).toBeGreaterThanOrEqual(290);
  expect((await res.json()).choices[0].message.content).toBe(DEFAULT_CONTENT);
});

test("client abort during headerDelayMs resolves waitForAbort", async () => {
  mock.setScenario("m", { headerDelayMs: 600_000 });
  const ac = new AbortController();
  const pending = fetch(`${mock.url}/v1/chat/completions`, {
    method: "POST",
    body: JSON.stringify({ model: "m", messages: [] }),
    signal: ac.signal,
  }).catch((err: unknown) => err);
  expect(await Promise.race([pending, Bun.sleep(200).then(() => "waiting")])).toBe("waiting");
  ac.abort();
  expect((await mock.waitForAbort("m", 5_000)).aborted).toBe(true);
  await pending;
});

test("endAfterChunks ends the body cleanly with no finish, usage or [DONE]", async () => {
  mock.setScenario("m", { usage, content: "a b c", endAfterChunks: 1 });
  const res = await post("/v1/chat/completions", {
    model: "m",
    messages: [],
    stream: true,
    stream_options: { include_usage: true },
  });
  const chunks = parseSse(await res.text()).map((f) => JSON.parse(f.data));
  expect(chunks.map((c) => c.choices[0].delta.content)).toEqual(["", "a"]);
  expect(chunks.some((c) => c.usage || c.choices[0].finish_reason)).toBe(false);
});

test("endAbruptly drops the connection after the kept chunks and is not a client abort", async () => {
  mock.setScenario("m", { content: "a b c", endAfterChunks: 2, endAbruptly: true });
  const res = await post("/v1/messages", { model: "m", max_tokens: 10, messages: [], stream: true });
  const reader = res.body!.getReader();
  const decoder = new TextDecoder();
  let received = "";
  const failure = await (async () => {
    for (;;) {
      const { value, done } = await reader.read();
      if (done) return "clean end";
      received += decoder.decode(value);
    }
  })().catch((err: unknown) => String(err));
  expect(failure).toContain("ECONNRESET");
  expect(parseSse(received).map((e) => e.event)).toEqual([
    "message_start",
    "content_block_start",
    "content_block_delta",
    "content_block_delta",
  ]);
  expect(mock.requests[0].aborted).toBe(false);
});

test("malformedFrameAfterChunks inserts one non-JSON frame and otherwise completes", async () => {
  mock.setScenario("m", { usage, content: "a b", malformedFrameAfterChunks: 1 });
  const res = await post("/v1/chat/completions", {
    model: "m",
    messages: [],
    stream: true,
    stream_options: { include_usage: true },
  });
  const text = await res.text();
  expect(text.split(MALFORMED_FRAME)).toHaveLength(2);
  const frames = parseSse(text).map((f) => f.data);
  expect(frames[2]).toBe("{not json");
  expect(frames.at(-1)).toBe("[DONE]");
  expect(JSON.parse(frames.at(-2)!).usage.prompt_tokens).toBe(100);
});

test.each<[Scenario, string]>([
  [{ headerDelayMs: -1 }, "headerDelayMs must be a non-negative integer"],
  [{ endAfterChunks: 1.5 }, "endAfterChunks must be a non-negative integer"],
  [{ stallAfterChunks: 1, endAfterChunks: 1 }, "at most one of stallAfterChunks, endAfterChunks"],
  [{ endAfterChunks: 0, malformedFrameAfterChunks: 0 }, "at most one of endAfterChunks, malformedFrameAfterChunks"],
  [{ endAbruptly: true }, "endAbruptly needs endAfterChunks"],
  [{ errorBody: "x" }, "errorBody needs status"],
  [{ retryAfter: 7 }, "retryAfter needs status"],
  [{ status: 429, retryAfter: -1 }, "retryAfter must be a non-negative integer"],
  [{ status: 500, paddingHeaders: [1] }, "paddingHeaders cannot be combined with status"],
  [{ paddingHeaders: [1.5] }, "paddingHeaders must be non-negative integers"],
  [{ stallAfterChunks: 1, keepAliveMs: 0 }, "keepAliveMs must be a positive integer"],
  [{ keepAliveMs: 50 }, "keepAliveMs needs stallAfterChunks"],
])("setScenario rejects %j", (scenario, message) => {
  expect(() => mock.setScenario("m", scenario)).toThrow(message);
});

test("unprefixed path is served and recorded verbatim with lower-cased headers", async () => {
  const res = await post("/messages", { model: "m", max_tokens: 10, messages: [] }, { "X-Api-Key": "mock-forwarded-cred" });
  expect(res.status).toBe(200);
  expect(mock.requests).toHaveLength(1);
  expect(mock.requests[0].path).toBe("/messages");
  expect(mock.requests[0].headers["x-api-key"]).toBe("mock-forwarded-cred");
  expect(mock.requests[0].body).toMatchObject({ model: "m" });
});

test("models lists exactly the models that have scenarios", async () => {
  mock.setScenario("alpha", {});
  mock.setScenario("beta", { usage: null });
  const body = await (await fetch(`${mock.url}/v1/models`)).json();
  expect(body.object).toBe("list");
  expect(body.data.map((m: { id: string }) => m.id)).toEqual(["alpha", "beta"]);
});

test("unknown path returns 404 JSON", async () => {
  const res = await fetch(`${mock.url}/v1/embeddings`, { method: "POST", body: "{}" });
  expect(res.status).toBe(404);
  expect((await res.json()).error.type).toBe("not_found");
});

test("waitForStall rejects with a clear message on timeout", async () => {
  await expect(mock.waitForStall("never", 50)).rejects.toThrow('no stall for model "never" within 50 ms');
});

test("setScenario rejects usage whose prompt_tokens does not include cached tokens", () => {
  expect(() => mock.setScenario("m", { usage: { prompt_tokens: 5, completion_tokens: 1, cached_tokens: 6 } })).toThrow(
    "prompt_tokens must include",
  );
});

// In a fresh process: the shared mock is cached per process, so another test file may have started it.
test("sharedMockUpstream rejects clearly when TS_E2E_MOCK_PORT is unset", () => {
  const { TS_E2E_MOCK_PORT: _, ...env } = process.env;
  const script =
    `import { sharedMockUpstream } from ${JSON.stringify(`${import.meta.dir}/upstream.ts`)};\n` +
    `sharedMockUpstream().then(() => { console.log("resolved"); process.exit(0); }, (e) => console.log("rejected: " + e.message));`;
  const child = Bun.spawnSync([process.execPath, "-e", script], { env, timeout: 10_000 });
  expect(child.stdout.toString()).toStartWith("rejected: sharedMockUpstream: TS_E2E_MOCK_PORT must be a port number");
});
