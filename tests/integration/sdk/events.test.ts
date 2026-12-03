import { describe, expect, test } from "bun:test";
import { BASE, TEST_TIMEOUT_MS, listen, poll, register, step, wire, type Listener, type Member } from "./helpers";

// A friend request is the cheapest way to make the server notify `to`.
async function notify(from: Member, to: Member): Promise<void> {
  await step("send friend request", from.client.POST("/friend-requests", { body: { handle: to.handle } }));
}

async function oldestFirstIds(member: Member, count: number): Promise<string[]> {
  const page = await poll(
    `${count} stored notification(s)`,
    () => step("list notifications", member.client.GET("/notifications", { params: { query: { limit: 100 } } })),
    (p) => p.items.length >= count,
  );
  return page.items.map((n) => n.id).reverse();
}

// Waits out a moment for a duplicate or extra event, which would otherwise arrive unasserted.
async function settled(listener: Listener, count: number) {
  await listener.waitFor(count);
  await Bun.sleep(500);
  for (const { id, event } of listener.events) {
    expect(id).toBe(event.notification.id);
    expect(event.notification.kind).toBe("friend_request");
  }
  return listener.events.map((e) => e.id);
}

describe.skipIf(!BASE)("streamEvents against the server", () => {
  test(
    "after a dropped connection the SDK resumes with Last-Event-ID: offline notifications arrive oldest first, no gaps, no duplicates",
    async () => {
      const [target, a, b, c, d] = [await register(), await register(), await register(), await register(), await register()];
      const link = wire();
      const listener = listen(target, link);
      try {
        await listener.connected();
        await notify(a, target);
        await listener.waitFor(1);

        link.drop();
        for (const sender of [b, c, d]) await notify(sender, target);
        const expected = await oldestFirstIds(target, 4);
        link.restore();

        expect(await settled(listener, 4)).toEqual(expected);
        expect(link.sent.map((s) => s.lastEventId)).toEqual([undefined, expected[0]]);
      } finally {
        await listener.close();
      }
    },
    TEST_TIMEOUT_MS,
  );

  test(
    "a new stream given the last seen id replays what was missed while closed, then streams live",
    async () => {
      const [target, a, b, c, d] = [await register(), await register(), await register(), await register(), await register()];
      const first = listen(target, wire());
      let resumeFrom: string | undefined;
      try {
        await first.connected();
        await notify(a, target);
        await first.waitFor(1);
        resumeFrom = first.events[0]?.id;
      } finally {
        await first.close();
      }
      expect(resumeFrom).toBeString();

      await notify(b, target);
      await notify(c, target);
      const second = listen(target, wire(), resumeFrom);
      try {
        await second.waitFor(2);
        await notify(d, target);
        const expected = await oldestFirstIds(target, 4);
        expect(await settled(second, 3)).toEqual(expected.slice(1));
      } finally {
        await second.close();
      }
    },
    TEST_TIMEOUT_MS,
  );
});
