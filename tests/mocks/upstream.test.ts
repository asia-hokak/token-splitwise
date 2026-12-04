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

function parseSse(text: string): { data: string }[] {
  return text
    .split("\n\n")
    .filter((f) => f.trim() !== "")
    .map((frame) => ({ data: frame.split("\n").find((l) => l.startsWith("data: "))?.slice(6) ?? "" }));
}

const usage = { prompt_tokens: 100, completion_tokens: 40, cached_tokens: 30, reasoning_tokens: 10 };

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

test("usage null omits usage from an OpenAI completion", async () => {
  mock.setScenario("m", { usage: null });
  const body = await (await post("/v1/chat/completions", { model: "m", messages: [] })).json();
  expect(body.choices[0].message.content).toBe(DEFAULT_CONTENT);
  expect("usage" in body).toBe(false);
});

const responsesUsage = {
  input_tokens: 100,
  input_tokens_details: { cached_tokens: 30 },
  output_tokens: 40,
  output_tokens_details: { reasoning_tokens: 10 },
  total_tokens: 140,
};

test("Responses non-stream returns output_text and usage with cached and reasoning details", async () => {
  mock.setScenario("m", { usage });
  const res = await post("/v1/responses", { model: "m", input: "hi" });
  const body = await res.json();
  expect(res.status).toBe(200);
  expect(body.object).toBe("response");
  expect(body.status).toBe("completed");
  expect(body.output).toHaveLength(1);
  expect(body.output[0].content).toEqual([{ type: "output_text", text: DEFAULT_CONTENT, annotations: [] }]);
  expect(body.usage).toEqual(responsesUsage);
});

test("Responses stream sends typed events with text deltas and ends with response.completed carrying usage", async () => {
  mock.setScenario("m", { usage, content: "a b c" });
  const res = await post("/v1/responses", { model: "m", input: "hi", stream: true });
  expect(res.headers.get("content-type")).toBe("text/event-stream");
  const text = await res.text();
  expect(text).not.toContain("[DONE]");
  const frames = text.split("\n\n").filter((f) => f.trim() !== "");
  const events = frames.map((f) => {
    const [eventLine, dataLine] = f.split("\n");
    const payload = JSON.parse(dataLine!.slice("data: ".length));
    expect(eventLine).toBe(`event: ${payload.type}`);
    return payload;
  });
  expect(events.map((e) => e.type)).toEqual([
    "response.created",
    "response.output_item.added",
    "response.output_text.delta",
    "response.output_text.delta",
    "response.output_text.delta",
    "response.output_text.done",
    "response.output_item.done",
    "response.completed",
  ]);
  expect(events.map((e) => e.sequence_number)).toEqual([0, 1, 2, 3, 4, 5, 6, 7]);
  expect(events.filter((e) => e.type === "response.output_text.delta").map((e) => e.delta).join("")).toBe("a b c");
  expect(events[0].response.status).toBe("in_progress");
  expect("usage" in events[0].response).toBe(false);
  const done = events.at(-1).response;
  expect(done.status).toBe("completed");
  expect(done.output[0].content[0].text).toBe("a b c");
  expect(done.usage).toEqual(responsesUsage);
});

test("usage null omits usage from a Responses completion and its completed event", async () => {
  mock.setScenario("m", { usage: null });
  const body = await (await post("/v1/responses", { model: "m", input: "hi" })).json();
  expect(body.output[0].content[0].text).toBe(DEFAULT_CONTENT);
  expect("usage" in body).toBe(false);
  const stream = await (await post("/v1/responses", { model: "m", input: "hi", stream: true })).text();
  expect(stream).toContain("response.completed");
  expect(stream).not.toContain('"usage"');
});

test("Responses stream faults count content deltas after the two preamble events", async () => {
  mock.setScenario("m", { usage, content: "a b c", endAfterChunks: 1 });
  const text = await (await post("/v1/responses", { model: "m", input: "hi", stream: true })).text();
  const types = parseSse(text).map((f) => JSON.parse(f.data).type);
  expect(types).toEqual(["response.created", "response.output_item.added", "response.output_text.delta"]);
});

test("forced status applies to the Responses route", async () => {
  mock.setScenario("m", { status: 500 });
  const res = await post("/responses", { model: "m", input: "hi" });
  expect(res.status).toBe(500);
  expect(typeof (await res.json()).error.message).toBe("string");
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
  const res = await post("/v1/chat/completions", { model: "m", messages: [], stream: true });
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
  expect(parseSse(received).map((e) => JSON.parse(e.data).choices[0].delta.content)).toEqual(["", "a", " b"]);
  expect(mock.requests[0].aborted).toBe(false);
});

test.each([false, true])("resetBeforeResponse drops the connection before any status line and is not a client abort (stream %p)", async (stream) => {
  mock.setScenario("m", { resetBeforeResponse: true });
  const failure = await post("/v1/chat/completions", { model: "m", messages: [], stream }).then(
    (res) => `HTTP ${res.status}`,
    (err: unknown) => String(err),
  );
  expect(failure).toContain("ECONNRESET");
  expect(mock.requests).toHaveLength(1);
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
  [{ status: 500, resetBeforeResponse: true }, "resetBeforeResponse cannot be combined with status"],
  [{ paddingHeaders: [1.5] }, "paddingHeaders must be non-negative integers"],
  [{ stallAfterChunks: 1, keepAliveMs: 0 }, "keepAliveMs must be a positive integer"],
  [{ keepAliveMs: 50 }, "keepAliveMs needs stallAfterChunks"],
])("setScenario rejects %j", (scenario, message) => {
  expect(() => mock.setScenario("m", scenario)).toThrow(message);
});

test.each([
  ["/openai/v1/chat/completions", "chat.completion"],
  ["/openai/v1/responses", "response"],
])("OpenCode Go path %s is served in its wire API's shape and recorded verbatim", async (path, object) => {
  const res = await post(path, { model: "m", messages: [], input: "hi" }, { authorization: "Bearer mock-go-key" });
  expect(res.status).toBe(200);
  expect((await res.json()).object).toBe(object);
  expect(mock.requests[0].path).toBe(path);
  expect(mock.requests[0].headers.authorization).toBe("Bearer mock-go-key");
});

const anthropicUsage = { input_tokens: 70, cache_read_input_tokens: 30, cache_creation_input_tokens: 0, output_tokens: 40 };

test.each(["/messages", "/v1/messages", "/anthropic/v1/messages"])(
  "Anthropic non-stream at %s returns a message with text and usage",
  async (path) => {
    mock.setScenario("m", { usage });
    const res = await post(path, { model: "m", max_tokens: 16, messages: [] }, { "x-api-key": "mock-anthropic-key" });
    const body = await res.json();
    expect(res.status).toBe(200);
    expect(body).toMatchObject({ type: "message", role: "assistant", model: "m", stop_reason: "end_turn" });
    expect(body.content).toEqual([{ type: "text", text: DEFAULT_CONTENT }]);
    expect(body.usage).toEqual(anthropicUsage);
    expect(mock.requests[0].path).toBe(path);
    expect(mock.requests[0].headers["x-api-key"]).toBe("mock-anthropic-key");
  },
);

test("Anthropic stream sends typed events, text deltas and usage on message_start and message_delta", async () => {
  mock.setScenario("m", { usage, content: "a b c" });
  const res = await post("/anthropic/v1/messages", { model: "m", max_tokens: 16, messages: [], stream: true });
  expect(res.headers.get("content-type")).toBe("text/event-stream");
  const text = await res.text();
  expect(text).not.toContain("[DONE]");
  const events = text
    .split("\n\n")
    .filter((f) => f.trim() !== "")
    .map((f) => {
      const [eventLine, dataLine] = f.split("\n");
      const payload = JSON.parse(dataLine!.slice("data: ".length));
      expect(eventLine).toBe(`event: ${payload.type}`);
      return payload;
    });
  expect(events.map((e) => e.type)).toEqual([
    "message_start",
    "content_block_start",
    "content_block_delta",
    "content_block_delta",
    "content_block_delta",
    "content_block_stop",
    "message_delta",
    "message_stop",
  ]);
  expect(events.filter((e) => e.type === "content_block_delta").map((e) => e.delta.text).join("")).toBe("a b c");
  expect(events[0].message.usage).toEqual({ ...anthropicUsage, output_tokens: 1 });
  expect(events[6].delta.stop_reason).toBe("end_turn");
  expect(events[6].usage).toEqual({ output_tokens: 40 });
});

test("usage null omits usage from an Anthropic message and its stream", async () => {
  mock.setScenario("m", { usage: null });
  const body = await (await post("/messages", { model: "m", messages: [] })).json();
  expect(body.content[0].text).toBe(DEFAULT_CONTENT);
  expect("usage" in body).toBe(false);
  const stream = await (await post("/messages", { model: "m", messages: [], stream: true })).text();
  expect(stream).toContain("message_stop");
  expect(stream).not.toContain('"usage"');
});

test("Anthropic stream faults count text deltas after the two preamble events", async () => {
  mock.setScenario("m", { usage, content: "a b c", endAfterChunks: 1 });
  const text = await (await post("/messages", { model: "m", messages: [], stream: true })).text();
  expect(parseSse(text).map((f) => JSON.parse(f.data).type)).toEqual(["message_start", "content_block_start", "content_block_delta"]);
});

test("forced status applies to the Anthropic route", async () => {
  mock.setScenario("m", { status: 401 });
  const res = await post("/anthropic/v1/messages", { model: "m", messages: [] });
  expect(res.status).toBe(401);
  expect(typeof (await res.json()).error.message).toBe("string");
});

test("a zstd body is decoded and recorded as JSON, with its content-encoding header", async () => {
  const body = { model: "m", input: [{ type: "message", role: "user", content: "x".repeat(2 << 20) }] };
  const res = await fetch(mock.url + "/responses", {
    method: "POST",
    headers: { "content-type": "application/json", "content-encoding": "zstd" },
    body: Bun.zstdCompressSync(JSON.stringify(body)),
  });
  expect(res.status).toBe(200);
  expect((await res.json()).output[0].content[0].text).toBe(DEFAULT_CONTENT);
  expect(mock.requests[0].headers["content-encoding"]).toBe("zstd");
  expect(mock.requests[0].body).toEqual(body);
});

test("a body that claims zstd but is not is a 400", async () => {
  const res = await post("/responses", { model: "m" }, { "content-encoding": "zstd" });
  expect(res.status).toBe(400);
});

test("unprefixed path is served and recorded verbatim with lower-cased headers", async () => {
  const res = await post("/chat/completions", { model: "m", messages: [] }, { "X-Api-Key": "mock-forwarded-cred" });
  expect(res.status).toBe(200);
  expect(mock.requests).toHaveLength(1);
  expect(mock.requests[0].path).toBe("/chat/completions");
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
