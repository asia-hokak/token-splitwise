import { describe, expect, test } from "bun:test";
import { poll } from "../../e2e/helpers";
import { BASE, TEST_TIMEOUT_MS, listen, register, step, wire, type Listener, type Member } from "./helpers";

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

// Delivery is at least once and a resume replays from 10 s before the cursor, so `repeatable`
// ids may arrive too, any id may arrive twice, and nothing expected may be missing.
async function expectDelivered(listener: Listener, expected: string[], repeatable: string[] = []) {
  const seen = () => new Set(listener.events.map((e) => e.event.notification.id));
  await poll(`ids ${expected.join(", ")}`, async () => seen(), (ids) => expected.every((id) => ids.has(id))).catch(() => undefined);
  // Waits out a moment for an extra event, which would otherwise arrive unasserted.
  await Bun.sleep(500);
  for (const { id, event } of listener.events) {
    expect(id).toBe(event.notification.id);
    expect(event.notification.kind).toBe("friend_request");
  }
  const allowed = new Set([...expected, ...repeatable]);
  expect({
    missing: expected.filter((id) => !seen().has(id)),
    unexpected: [...seen()].filter((id) => !allowed.has(id)),
  }).toEqual({ missing: [], unexpected: [] });
}

describe.skipIf(!BASE)("streamEvents against the server", () => {
  test(
    "after a dropped connection the SDK resumes with Last-Event-ID: every offline notification arrives",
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

        await expectDelivered(listener, expected);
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
        await expectDelivered(second, expected.slice(1), expected.slice(0, 1));
      } finally {
        await second.close();
      }
    },
    TEST_TIMEOUT_MS,
  );
});
