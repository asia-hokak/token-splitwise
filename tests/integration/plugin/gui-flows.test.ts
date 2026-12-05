import { afterEach, beforeAll, describe, expect, test } from "bun:test";
import { type FlowReply, createFlows } from "../../../src/opencode-plugin/src/gui-flows";
import { BASE, TEST_TIMEOUT_MS, type User, displayName, listed, newUser } from "../../e2e/helpers";
import { envFor } from "./helpers";

type Flows = ReturnType<typeof createFlows>;

// The desktop window's RPC path: flowStart, then flowAnswer with the step's index or text.
describe.skipIf(!BASE)("/friends in the desktop window, through the flow RPCs, against the server", () => {
  let a: User;
  let b: User;
  const opened: Flows[] = [];
  const replies: FlowReply[] = [];

  const flowsFor = (user: User) => {
    const flows = createFlows({}, envFor(user), fetch);
    opened.push(flows);
    return flows;
  };
  const step = (reply: FlowReply) => {
    replies.push(reply);
    if ("done" in reply) throw new Error(`flow ended: ${JSON.stringify(reply)}`);
    return reply;
  };
  const done = (reply: FlowReply) => {
    replies.push(reply);
    if (!("done" in reply)) throw new Error(`flow did not end: ${JSON.stringify(reply.step)}`);
    return reply.toasts.map(({ message, variant }) => ({ message, variant }));
  };

  beforeAll(async () => {
    [a, b] = [await newUser(), await newUser()];
  });

  afterEach(() => opened.splice(0).forEach((flows) => flows.close()));

  test(
    "A sends a request by handle, B accepts it by index, and no reply carries a session token",
    async () => {
      const aName = await displayName(a);
      const sender = flowsFor(a);
      const menu = step(await sender.start({ command: "friends" }));
      expect(menu.step).toMatchObject({ kind: "select", title: "Friends" });
      const prompt = step(await sender.answer({ flow: menu.flow, seq: menu.seq, answer: 1 }));
      expect(prompt.step).toMatchObject({ kind: "prompt", title: "Add a friend" });
      expect(done(await sender.answer({ flow: prompt.flow, seq: prompt.seq, answer: b.handle }))).toEqual([
        { message: `Friend request sent to @${b.handle}.`, variant: "success" },
      ]);

      const receiver = flowsFor(b);
      const inbox = step(await receiver.start({ command: "friends" }));
      expect(inbox.step).toMatchObject({ kind: "select", title: "Friends · 1 incoming request" });
      const requests = step(await receiver.answer({ flow: inbox.flow, seq: inbox.seq, answer: 0 }));
      expect(requests.step).toMatchObject({
        kind: "select",
        title: "Friend requests",
        options: [{ title: aName, group: "Incoming" }],
      });
      const decision = step(await receiver.answer({ flow: requests.flow, seq: requests.seq, answer: 0 }));
      expect(decision.step).toMatchObject({ kind: "select", options: [{ title: "Accept" }, { title: "Decline" }] });
      expect(done(await receiver.answer({ flow: decision.flow, seq: decision.seq, answer: 0 }))).toEqual([
        { message: `You and ${aName} are now friends.`, variant: "success" },
      ]);

      expect((await listed(a, "/friends")).map((f) => f.user.id)).toEqual([b.id]);
      const sent = JSON.stringify(replies);
      for (const secret of [a.session.bearer, b.session.bearer, a.key, b.key]) expect(sent).not.toContain(secret);
    },
    TEST_TIMEOUT_MS,
  );
});
