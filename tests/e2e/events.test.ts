import { describe, expect, test } from "bun:test";
import { BASE, type Frame, TEST_TIMEOUT_MS, type User, befriend, call, must, newUser, once, poll, pumpFrames, sendFriendRequest, url } from "./helpers";

type Cursor = { header?: string; query?: string };

// The contract's 10 s: delivery may run that far out of id order, and a resume replays that far back.
const WINDOW_MS = 10_000;
// created_at stands in for the time inside the id, which the contract does not expose.
const MARGIN_MS = 1_000;

async function connectEvents(user: User, cursor: Cursor = {}) {
  const controller = new AbortController();
  const headers: Record<string, string> = { authorization: `Bearer ${user.session.bearer}`, accept: "text/event-stream" };
  if (cursor.header !== undefined) headers["last-event-id"] = cursor.header;
  const query = cursor.query !== undefined ? `?last_event_id=${encodeURIComponent(cursor.query)}` : "";
  const res = await fetch(url(`/events${query}`), { headers, signal: controller.signal });
  if (res.status !== 200 || !res.body) {
    controller.abort();
    throw new Error(`GET /events: expected HTTP 200, got ${res.status}`);
  }
  const frames: Frame[] = [];
  // Rejects only when close() aborts the fetch.
  pumpFrames(res.body, frames).catch(() => undefined);
  return {
    frames,
    close: () => controller.abort(),
    waitFor: (count: number) => poll(`${count} SSE frame(s)`, async () => frames.length, (n) => n >= count, 10_000),
  };
}

async function notifications(user: User) {
  return must(await call("GET", "/notifications?limit=100", { session: user.session }), 200, "list notifications").items;
}

const lookBack = once(async () => {
  const target = await newUser();
  const senders = [await newUser(), await newUser(), await newUser()];
  await sendFriendRequest(senders[0], target);
  await sendFriendRequest(senders[1], target);
  await Bun.sleep(WINDOW_MS + 2 * MARGIN_MS);
  await sendFriendRequest(senders[2], target);
  const newestFirst = await notifications(target);
  expect(newestFirst).toHaveLength(3);
  const [newest, middle, oldest] = newestFirst;
  expect(Date.parse(newest.created_at) - Date.parse(middle.created_at)).toBeGreaterThan(WINDOW_MS + MARGIN_MS);
  return { target, newest: newest.id as string, middle: middle.id as string, oldest: oldest.id as string };
});

function distinctIds(frames: Frame[]): (string | undefined)[] {
  return [...new Set(frames.map((f) => f.id))];
}

describe.skipIf(!BASE)("event stream", () => {
  for (const [via, name] of [
    ["header", "Last-Event-ID"],
    ["query", "?last_event_id="],
  ] as const) {
    test(
      `${name} replays from 10 s before the cursor, oldest first past the out-of-order window, and nothing older`,
      async () => {
        const { target, newest, middle, oldest } = await lookBack();
        const events = await connectEvents(target, { [via]: oldest });
        try {
          await poll("the newest id", async () => events.frames.some((f) => f.id === newest), Boolean, 10_000);
          await Bun.sleep(500);
          expect(distinctIds(events.frames).filter((id) => id !== oldest)).toEqual([middle, newest]);
          for (const frame of events.frames) {
            const event = JSON.parse(frame.data);
            expect(event.type).toBe("notification");
            expect(event.notification.id).toBe(frame.id);
            expect(event.notification.kind).toBe("friend_request");
          }
        } finally {
          events.close();
        }

        const resumed = await connectEvents(target, { [via]: newest });
        try {
          await Bun.sleep(1_000);
          expect(resumed.frames.filter((f) => f.id !== newest)).toEqual([]);
        } finally {
          resumed.close();
        }
      },
      TEST_TIMEOUT_MS,
    );
  }

  test(
    "with both Last-Event-ID and ?last_event_id=, the header wins and the query is ignored, even when malformed",
    async () => {
      const { target, newest, middle, oldest } = await lookBack();
      const headerOldest = await connectEvents(target, { header: oldest, query: newest });
      const headerNewest = await connectEvents(target, { header: newest, query: oldest });
      const malformedQuery = await connectEvents(target, { header: oldest, query: "bad.id" });
      try {
        await poll(
          "the newest id",
          async () => [headerOldest, malformedQuery].every((s) => s.frames.some((f) => f.id === newest)),
          Boolean,
          10_000,
        );
        await Bun.sleep(1_000);
        expect(distinctIds(headerOldest.frames).filter((id) => id !== oldest)).toEqual([middle, newest]);
        expect(distinctIds(headerNewest.frames).filter((id) => id !== newest)).toEqual([]);
        expect(distinctIds(malformedQuery.frames).filter((id) => id !== oldest)).toEqual([middle, newest]);
      } finally {
        headerOldest.close();
        headerNewest.close();
        malformedQuery.close();
      }
    },
    TEST_TIMEOUT_MS,
  );

  test(
    "a malformed ?last_event_id= is 400 validation_failed keyed by last_event_id",
    async () => {
      const user = await newUser();
      for (const malformed of ["a".repeat(65), "bad.id", "bad id"]) {
        const res = await fetch(url(`/events?last_event_id=${encodeURIComponent(malformed)}`), {
          headers: { authorization: `Bearer ${user.session.bearer}`, accept: "text/event-stream" },
          signal: AbortSignal.timeout(10_000),
        });
        const body = res.status === 400 ? await res.json() : await res.body?.cancel();
        expect({ malformed, status: res.status, error: body?.error }).toEqual({
          malformed,
          status: 400,
          error: expect.objectContaining({ code: "validation_failed", fields: expect.objectContaining({ last_event_id: expect.any(String) }) }),
        });
      }
    },
    TEST_TIMEOUT_MS,
  );

  test(
    "an empty cursor is no resume: ?last_event_id= replays nothing, and an empty Last-Event-ID leaves the query in use",
    async () => {
      const { target, newest, middle, oldest } = await lookBack();
      const emptyQuery = await connectEvents(target, { query: "" });
      const emptyHeader = await connectEvents(target, { header: "", query: oldest });
      try {
        await poll("the newest id", async () => emptyHeader.frames.some((f) => f.id === newest), Boolean, 10_000);
        await Bun.sleep(1_000);
        expect(distinctIds(emptyHeader.frames).filter((id) => id !== oldest)).toEqual([middle, newest]);
        expect(emptyQuery.frames).toEqual([]);
      } finally {
        emptyQuery.close();
        emptyHeader.close();
      }
    },
    TEST_TIMEOUT_MS,
  );

  test(
    "without Last-Event-ID nothing is replayed",
    async () => {
      const [target, sender] = [await newUser(), await newUser()];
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
      const [target, sender] = [await newUser(), await newUser()];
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

describe.skipIf(!BASE)("friend request notifications", () => {
  test(
    "accepting notifies the requester with friend_request_accepted about that request; declining notifies no one",
    async () => {
      const [requester, decliner, accepter] = [await newUser(), await newUser(), await newUser()];
      const declined = await sendFriendRequest(requester, decliner);
      must(await call("POST", `/friend-requests/${declined.id}/decline`, { session: decliner.session }), 200, "decline friend request");
      const accepted = await befriend(requester, accepter);

      const received = await poll("a notification for the requester", () => notifications(requester), (items) => items.length > 0);
      expect(received.map((n) => [n.kind, n.subject])).toEqual([["friend_request_accepted", { type: "friend_request", id: accepted.id }]]);
      for (const recipient of [decliner, accepter]) {
        expect((await notifications(recipient)).map((n) => n.kind)).toEqual(["friend_request"]);
      }
    },
    TEST_TIMEOUT_MS,
  );

  test(
    "?unread=true lists only the notifications not yet marked read, and unread=false or no filter lists both",
    async () => {
      const target = await newUser();
      for (const sender of [await newUser(), await newUser()]) await sendFriendRequest(sender, target);
      const [kept, marked] = await poll("two notifications", () => notifications(target), (items) => items.length === 2);
      const both = [kept.id, marked.id].sort();
      const listedIds = async (query: string) =>
        must(await call("GET", `/notifications?${query}limit=100`, { session: target.session }), 200, `list notifications ?${query}`)
          .items.map((n: { id: string }) => n.id)
          .sort();
      expect(await listedIds("unread=true&")).toEqual(both);
      must(await call("POST", "/notifications/read", { session: target.session, body: { ids: [marked.id] } }), 204, "mark one read");
      expect({ unread: await listedIds("unread=true&"), all: await listedIds("unread=false&"), none: await listedIds("") }).toEqual({
        unread: [kept.id],
        all: both,
        none: both,
      });
    },
    TEST_TIMEOUT_MS,
  );
});
