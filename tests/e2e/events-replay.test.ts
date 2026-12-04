import { describe, expect, test } from "bun:test";
import { BASE, type Frame, TEST_TIMEOUT_MS, type User, listed, newUser, poll, pumpFrames, sendFriendRequest, url } from "./helpers";

const SETTLE_MS = 500;
const HEADERS_TIMEOUT_MS = 10_000;
const SLOT_RELEASE_MS = 5_000;
const RECONNECT_CYCLES = 24;
const BACKGROUND_EVENTS = 16;
const CONCURRENT_STREAMS = 4;
// The server hashes at most 4 passwords at once and refuses a registration that waits too long.
const REGISTRATIONS_AT_ONCE = 4;

type Stream = { status: number; text: string; frames: Frame[]; close: () => Promise<void> };

async function open(user: User, lastEventId?: string, signal?: AbortSignal): Promise<Stream> {
  const controller = new AbortController();
  signal?.addEventListener("abort", () => controller.abort());
  const headers: Record<string, string> = { authorization: `Bearer ${user.session.bearer}`, accept: "text/event-stream" };
  if (lastEventId !== undefined) headers["last-event-id"] = lastEventId;
  const timer = setTimeout(() => controller.abort(new Error(`GET /events sent no response within ${HEADERS_TIMEOUT_MS} ms`)), HEADERS_TIMEOUT_MS);
  const res = await fetch(url("/events"), { headers, signal: controller.signal }).finally(() => clearTimeout(timer));
  const frames: Frame[] = [];
  if (res.status !== 200 || !res.body) {
    return { status: res.status, text: await res.text(), frames, close: async () => undefined };
  }
  // Rejects only once close() aborts the fetch; awaiting it means no frame lands after close().
  const reading = pumpFrames(res.body, frames).catch(() => undefined);
  return {
    status: 200,
    text: "",
    frames,
    close: async () => {
      controller.abort();
      await reading;
    },
  };
}

// A closed stream keeps one of the user's 5 stream slots until the server notices the close, so
// 429 rate_limited is retried briefly; its Retry-After is a fixed 30 s, far longer than that takes.
async function connect(user: User, lastEventId?: string): Promise<Stream> {
  const deadline = Date.now() + SLOT_RELEASE_MS;
  for (;;) {
    const stream = await open(user, lastEventId);
    if (stream.status === 200) return stream;
    if (stream.status !== 429 || !stream.text.includes('"code":"rate_limited"') || Date.now() > deadline) {
      throw new Error(`GET /events (Last-Event-ID ${lastEventId ?? "none"}): expected HTTP 200, got ${stream.status}: ${stream.text.slice(0, 300)}`);
    }
    await Bun.sleep(250);
  }
}

function ids(frames: Frame[]): string[] {
  return frames.map((f) => f.id ?? "<frame without id>");
}

// Never throws on a timeout, so the caller's assertion names the missing or extra ids.
async function settled(stream: Stream, expected: string[], received: Frame[] = []): Promise<string[]> {
  await poll(
    `ids ${expected.join(", ")}`,
    async () => new Set(ids([...received, ...stream.frames])),
    (seen) => expected.every((id) => seen.has(id)),
  ).then(
    () => Bun.sleep(SETTLE_MS),
    () => undefined,
  );
  return ids(stream.frames);
}

// Delivery is at least once and a resume replays from 10 s before the cursor, so the caller's
// notifications in that span may repeat; tests here create them all within a few seconds.
function expectDelivered(got: string[], expected: string[], repeatable: string[] = []): void {
  const allowed = new Set([...expected, ...repeatable]);
  const seen = new Set(got);
  expect({
    missing: expected.filter((id) => !seen.has(id)),
    unexpected: [...seen].filter((id) => !allowed.has(id)),
  }).toEqual({ missing: [], unexpected: [] });
}

function expectWellFormed(frames: Frame[]): void {
  for (const frame of frames) {
    const event = JSON.parse(frame.data);
    expect(event.type).toBe("notification");
    expect(event.notification.id).toBe(frame.id);
    expect(event.notification.kind).toBe("friend_request");
  }
}

async function oldestFirst(user: User): Promise<string[]> {
  return (await listed(user, "/notifications")).map((n) => n.id).reverse();
}

function after(all: string[], cursor: string): string[] {
  const at = all.indexOf(cursor);
  if (at < 0) throw new Error(`cursor ${cursor} is not among the user's notifications`);
  return all.slice(at + 1);
}

// The server may take a moment to notice a closed connection, so 429 is retried briefly.
async function acceptedStreams(user: User, cursor: string, timeoutMs = SLOT_RELEASE_MS): Promise<Stream[]> {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    const streams = await Promise.all(Array.from({ length: CONCURRENT_STREAMS }, () => open(user, cursor)));
    if (streams.every((s) => s.status === 200)) return streams;
    await Promise.all(streams.map((s) => s.close()));
    const refused = streams.filter((s) => s.status !== 200);
    if (refused.some((s) => s.status !== 429) || Date.now() > deadline) {
      throw new Error(`fresh streams refused after the aborts: ${refused.map((s) => `HTTP ${s.status} ${s.text.slice(0, 200)}`).join("; ")}`);
    }
    await Bun.sleep(250);
  }
}

async function users(count: number): Promise<User[]> {
  const created: User[] = [];
  while (created.length < count) {
    const batch = Math.min(REGISTRATIONS_AT_ONCE, count - created.length);
    created.push(...(await Promise.all(Array.from({ length: batch }, () => newUser()))));
  }
  return created;
}

describe.skipIf(!BASE)("event stream replay under reconnects", () => {
  test(
    `${RECONNECT_CYCLES} disconnect/reconnect cycles with Last-Event-ID while events are produced deliver every event at least once`,
    async () => {
      const [target, seeder, ...senders] = await users(2 + RECONNECT_CYCLES + BACKGROUND_EVENTS);
      const offline = senders.slice(0, RECONNECT_CYCLES);
      const background = senders.slice(RECONNECT_CYCLES);
      await sendFriendRequest(seeder, target);
      const [seed] = await oldestFirst(target);

      const producing = (async () => {
        for (const sender of background) {
          await Bun.sleep(Math.random() * 250);
          await sendFriendRequest(sender, target);
        }
      })();

      const received: Frame[] = [];
      let cursor = seed;
      for (const sender of offline) {
        const stream = await connect(target, cursor);
        await Bun.sleep(30 + Math.random() * 150);
        await stream.close();
        received.push(...stream.frames);
        cursor = received.at(-1)?.id ?? cursor;
        await sendFriendRequest(sender, target);
      }
      await producing;

      const expected = after(await oldestFirst(target), seed);
      expect(expected).toHaveLength(RECONNECT_CYCLES + BACKGROUND_EVENTS);
      const last = await connect(target, cursor);
      try {
        await settled(last, expected, received);
      } finally {
        await last.close();
      }
      received.push(...last.frames);
      expectDelivered(ids(received), expected, [seed]);
      expectWellFormed(received);
    },
    TEST_TIMEOUT_MS,
  );

  test(
    `${CONCURRENT_STREAMS} concurrent streams of one user each see every event and never another user's`,
    async () => {
      const [alice, bob, seeder, ...senders] = await users(3 + 12);
      await Promise.all([sendFriendRequest(seeder, alice), sendFriendRequest(seeder, bob)]);
      const [[aliceSeed], [bobSeed]] = await Promise.all([oldestFirst(alice), oldestFirst(bob)]);

      const aliceStreams = await Promise.all(Array.from({ length: CONCURRENT_STREAMS }, () => connect(alice, aliceSeed)));
      const bobStreams = await Promise.all([connect(bob, bobSeed), connect(bob, bobSeed)]);
      try {
        await Promise.all(
          [alice, bob].map(async (target) => {
            for (const sender of senders) await sendFriendRequest(sender, target);
          }),
        );
        const aliceExpected = after(await oldestFirst(alice), aliceSeed);
        const bobExpected = after(await oldestFirst(bob), bobSeed);
        expect(aliceExpected).toHaveLength(senders.length);
        expect(bobExpected).toHaveLength(senders.length);

        const [aliceSeen, bobSeen] = await Promise.all([
          Promise.all(aliceStreams.map((s) => settled(s, aliceExpected))),
          Promise.all(bobStreams.map((s) => settled(s, bobExpected))),
        ]);
        for (const seen of aliceSeen) expectDelivered(seen, aliceExpected, [aliceSeed]);
        for (const seen of bobSeen) expectDelivered(seen, bobExpected, [bobSeed]);
        for (const stream of [...aliceStreams, ...bobStreams]) expectWellFormed(stream.frames);
      } finally {
        await Promise.all([...aliceStreams, ...bobStreams].map((s) => s.close()));
      }
    },
    TEST_TIMEOUT_MS,
  );

  test(
    "the latest id replays nothing new; another user's id and a never-issued id replay nothing",
    async () => {
      const [alice, bob, s1, s2, s3, ...liveSenders] = await users(5 + 2);
      await sendFriendRequest(s1, bob);
      await sendFriendRequest(s1, alice);
      const [aliceFirst] = await oldestFirst(alice);
      await sendFriendRequest(s2, bob);
      await sendFriendRequest(s2, alice);

      const bobEarlier = await oldestFirst(bob);
      const latest = await connect(bob, bobEarlier.at(-1));
      try {
        await sendFriendRequest(s3, bob);
        const live = (await oldestFirst(bob)).slice(-1);
        expectDelivered(await settled(latest, live), live, bobEarlier);
      } finally {
        await latest.close();
      }
      const bobAll = await oldestFirst(bob);
      expect(bobAll).toHaveLength(3);

      const real = bobAll[2];
      const alphabet = [...new Set(real.replace(/[^0-9A-Za-z]/g, ""))];
      const replayNothing = [
        aliceFirst,
        real.replace(/[0-9A-Za-z]/g, "0"),
        real.slice(0, -1) + (alphabet.find((c) => c !== real.at(-1)) ?? "0"),
        "0",
        "z".repeat(64),
        "-",
        "_",
        crypto.randomUUID().replaceAll("-", ""),
      ];
      for (let i = 0; i < replayNothing.length; i += CONCURRENT_STREAMS) {
        const batch = replayNothing.slice(i, i + CONCURRENT_STREAMS);
        const streams = await Promise.all(batch.map((id) => connect(bob, id)));
        try {
          await Bun.sleep(SETTLE_MS);
          expect(streams.map((s, j) => [batch[j], ids(s.frames)])).toEqual(batch.map((id) => [id, []]));
          await sendFriendRequest(liveSenders[i / CONCURRENT_STREAMS], bob);
          const live = (await oldestFirst(bob)).slice(-1);
          const seen = await Promise.all(streams.map((s) => settled(s, live)));
          expect(seen.map((got, j) => [batch[j], [...new Set(got)]])).toEqual(batch.map((id) => [id, live]));
        } finally {
          await Promise.all(streams.map((s) => s.close()));
        }
      }

      for (const malformed of ["a".repeat(65), "bad.id", "bad id"]) {
        expect({ malformed, status: (await open(bob, malformed)).status }).toEqual({ malformed, status: 400 });
      }
    },
    TEST_TIMEOUT_MS,
  );

  test(
    "after abruptly aborted streams the server still accepts and serves fresh streams",
    async () => {
      const [target, seeder, ...senders] = await users(2 + 6);
      await sendFriendRequest(seeder, target);
      const [seed] = await oldestFirst(target);
      for (const sender of senders.slice(0, 5)) await sendFriendRequest(sender, target);
      const expected = after(await oldestFirst(target), seed);

      const statuses = new Set<number>();
      await Promise.all(
        Array.from({ length: 30 }, async () => {
          const abort = new AbortController();
          setTimeout(() => abort.abort(), Math.random() * 100);
          const stream = await open(target, seed, abort.signal).catch((err: Error) => {
            if (err.name !== "AbortError") throw err;
          });
          if (stream) statuses.add(stream.status);
          await stream?.close();
        }),
      );
      for (let i = 0; i < 30; i++) {
        const stream = await open(target, seed);
        statuses.add(stream.status);
        await stream.close();
      }
      expect([...statuses].filter((s) => s !== 200 && s !== 429)).toEqual([]);

      const fresh = await acceptedStreams(target, seed);
      try {
        for (const seen of await Promise.all(fresh.map((s) => settled(s, expected)))) expectDelivered(seen, expected, [seed]);
        await sendFriendRequest(senders[5], target);
        const live = after(await oldestFirst(target), seed);
        for (const seen of await Promise.all(fresh.map((s) => settled(s, live)))) expectDelivered(seen, live, [seed]);
      } finally {
        await Promise.all(fresh.map((s) => s.close()));
      }
    },
    TEST_TIMEOUT_MS,
  );
});
