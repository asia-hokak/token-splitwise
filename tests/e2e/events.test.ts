import { describe, expect, test } from "bun:test";
import { BASE, TEST_TIMEOUT_MS, type User, call, must, newUser, poll, url } from "./helpers";

type Frame = { id?: string; data: string };

async function connectEvents(user: User, lastEventId?: string) {
  const controller = new AbortController();
  const headers: Record<string, string> = { authorization: `Bearer ${user.session.bearer}`, accept: "text/event-stream" };
  if (lastEventId) headers["last-event-id"] = lastEventId;
  const res = await fetch(url("/events"), { headers, signal: controller.signal });
  if (res.status !== 200 || !res.body) {
    controller.abort();
    throw new Error(`GET /events: expected HTTP 200, got ${res.status}`);
  }
  const frames: Frame[] = [];
  const reader = res.body.getReader();
  const decoder = new TextDecoder();
  let buffer = "";
  // Rejects only when close() aborts the fetch.
  (async () => {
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
  })().catch(() => undefined);
  return {
    frames,
    close: () => controller.abort(),
    waitFor: (count: number) => poll(`${count} SSE frame(s)`, async () => frames.length, (n) => n >= count, 10_000),
  };
}

async function notifications(user: User) {
  return must(await call("GET", "/notifications?limit=100", { session: user.session }), 200, "list notifications").items;
}

async function sendFriendRequest(from: User, to: User) {
  must(await call("POST", "/friend-requests", { session: from.session, body: { handle: to.handle } }), 201, "send friend request");
}

describe.skipIf(!BASE)("event stream", () => {
  test(
    "Last-Event-ID replays only the later notifications, oldest first, then nothing older",
    async () => {
      const target = await newUser();
      for (const sender of await Promise.all([newUser(), newUser(), newUser()])) {
        await sendFriendRequest(sender, target);
      }
      const newestFirst = await notifications(target);
      expect(newestFirst).toHaveLength(3);
      const [newest, middle, oldest] = newestFirst;

      const events = await connectEvents(target, oldest.id);
      try {
        await events.waitFor(2);
        await Bun.sleep(500);
        expect(events.frames.map((f) => f.id)).toEqual([middle.id, newest.id]);
        for (const frame of events.frames) {
          const event = JSON.parse(frame.data);
          expect(event.type).toBe("notification");
          expect(event.notification.id).toBe(frame.id);
          expect(event.notification.kind).toBe("friend_request");
        }
      } finally {
        events.close();
      }
    },
    TEST_TIMEOUT_MS,
  );

  test(
    "without Last-Event-ID nothing is replayed",
    async () => {
      const [target, sender] = await Promise.all([newUser(), newUser()]);
      await sendFriendRequest(sender, target);
      expect(await notifications(target)).toHaveLength(1);

      const events = await connectEvents(target);
      try {
        await Bun.sleep(1_000);
        expect(events.frames).toEqual([]);
      } finally {
        events.close();
      }
    },
    TEST_TIMEOUT_MS,
  );

  test(
    "a notification created while connected is delivered live",
    async () => {
      const [target, sender] = await Promise.all([newUser(), newUser()]);
      const events = await connectEvents(target);
      try {
        await sendFriendRequest(sender, target);
        await events.waitFor(1);
        const [created] = await notifications(target);
        const event = JSON.parse(events.frames[0].data);
        expect(events.frames[0].id).toBe(created.id);
        expect(event.type).toBe("notification");
        expect(event.notification.id).toBe(created.id);
        expect(event.notification.kind).toBe("friend_request");
      } finally {
        events.close();
      }
    },
    TEST_TIMEOUT_MS,
  );
});
