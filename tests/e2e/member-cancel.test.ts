import { describe, expect, test } from "bun:test";
import {
  BASE,
  TEST_TIMEOUT_MS,
  befriend,
  call,
  createMockProvider,
  createShare,
  mockUpstream,
  must,
  newUser,
  openStream,
  readSSE,
  within,
  type User,
} from "./helpers";

// Contract: "within about a second"; the rest is slack for a loaded machine, not a contract value.
const CANCEL_BOUND_MS = 2_500;

const CASES: [string, string, (g: GroupShare) => User][] = [
  ["the owner removes A", "removed", (g) => g.owner],
  ["A leaves", "leaves", (g) => g.a],
];

type GroupShare = Awaited<ReturnType<typeof groupShare>>;

// A third user lends: removing a member also revokes the group shares they lend, which would end B's stream too.
async function groupShare(slug: string) {
  const [owner, a, b] = await Promise.all([newUser(), newUser(), newUser()]);
  await Promise.all([befriend(a, owner), befriend(b, owner)]);
  const group = must(await call("POST", "/groups", { session: owner.session, body: { name: `e2e ${slug}` } }), 201, "create group");
  for (const member of [a, b]) {
    must(await call("POST", `/groups/${group.id}/members`, { session: owner.session, body: { user_id: member.id } }), 201, "add member");
  }
  const models = { a: `e2e-mcancel-${slug}-a`, b: `e2e-mcancel-${slug}-b` };
  const lent = await createMockProvider(owner, [models.a, models.b]);
  const share = await createShare(owner, lent.provider.id, { groupId: group.id }, { models: [models.a, models.b] });
  return { owner, a, b, group, models, share };
}

async function stalledStream(user: User, shareId: string, model: string, controller: AbortController) {
  const mock = await mockUpstream();
  mock.setScenario(model, { stallAfterChunks: 1 });
  const res = await openStream(user.key, `${shareId}/${model}`, controller.signal);
  if (res.status !== 200) throw new Error(`stream as ${user.handle} on ${model}: expected HTTP 200, got ${res.status}: ${await res.text()}`);
  const upstream = await mock.waitForStall(model, 10_000);
  let ended = false;
  const result = readSSE(res).finally(() => {
    ended = true;
  });
  return { upstream, result, ended: () => ended };
}

describe.skipIf(!BASE)("a member removed from or leaving a group loses only their own in-flight requests", () => {
  test.each(CASES)(
    "when %s, A's stream on the group share ends with share_revoked within about a second and B's stays open",
    async (_name, slug, remover) => {
      const g = await groupShare(slug);
      const mock = await mockUpstream();
      const [controllerA, controllerB] = [new AbortController(), new AbortController()];
      try {
        const a = await stalledStream(g.a, g.share.id, g.models.a, controllerA);
        const b = await stalledStream(g.b, g.share.id, g.models.b, controllerB);

        const started = performance.now();
        must(await call("DELETE", `/groups/${g.group.id}/members/${g.a.id}`, { session: remover(g).session }), 204, "remove A from the group");
        const streamA = await within(a.result, CANCEL_BOUND_MS, "A's stream ending after the removal");
        const endedAfterMs = performance.now() - started;
        const abortedUpstream = await mock.waitForAbort(g.models.a, CANCEL_BOUND_MS);
        // B gets the whole window A had to be cancelled in.
        await Bun.sleep(Math.max(0, started + CANCEL_BOUND_MS - performance.now()));

        expect(JSON.parse(streamA.data.at(-1) ?? "{}").error?.code).toBe("share_revoked");
        expect(endedAfterMs).toBeLessThan(CANCEL_BOUND_MS);
        expect(abortedUpstream).toBe(a.upstream);
        expect({ ended: b.ended(), upstreamAborted: b.upstream.aborted }).toEqual({ ended: false, upstreamAborted: false });
      } finally {
        controllerA.abort();
        controllerB.abort();
      }
    },
    TEST_TIMEOUT_MS,
  );
});
