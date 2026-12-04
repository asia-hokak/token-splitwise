import { beforeAll, describe, expect, test } from "bun:test";
import { BASE, befriend, listIds, registerUser, type User } from "./helpers";

const SETTLE_MS = 1_000;

async function replayed(user: User, resume: { header?: string; query?: string }): Promise<{ status: number; ids: string[] }> {
  const controller = new AbortController();
  const query = resume.query ? `?last_event_id=${encodeURIComponent(resume.query)}` : "";
  const headers: Record<string, string> = { authorization: `Bearer ${user.token}` };
  if (resume.header) headers["last-event-id"] = resume.header;
  const res = await fetch(`${BASE}/api/events${query}`, { headers, signal: controller.signal });
  let text = "";
  const reading = (async () => {
    const decoder = new TextDecoder();
    for await (const chunk of res.body ?? []) text += decoder.decode(chunk, { stream: true });
  })().catch(() => undefined);
  await Bun.sleep(SETTLE_MS);
  controller.abort();
  await reading;
  return { status: res.status, ids: [...text.matchAll(/^id: ?(.*)$/gm)].map((m) => m[1]) };
}

describe.skipIf(!BASE)("event stream resume cursor", () => {
  let A: User, B: User;
  let aliceId: string, bobId: string;

  beforeAll(async () => {
    const C = await registerUser();
    [A, B] = [await registerUser(), await registerUser()];
    await befriend(C, A);
    await befriend(C, B);
    [aliceId] = await listIds(A, "/notifications");
    [bobId] = await listIds(B, "/notifications");
    if (!aliceId || !bobId) throw new Error("setup: a friend request left no notification");
  });

  test("B's own id replays B's notification", async () => {
    expect(await replayed(B, { header: bobId })).toEqual({ status: 200, ids: [bobId] });
  });

  test("another user's id replays nothing, exactly like a never-issued id", async () => {
    const neverIssued = await replayed(B, { header: crypto.randomUUID() });
    expect(neverIssued).toEqual({ status: 200, ids: [] });
    expect(await replayed(B, { header: aliceId })).toEqual(neverIssued);
    expect(await replayed(B, { query: aliceId })).toEqual(neverIssued);
  });
});
