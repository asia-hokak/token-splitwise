// seed <run-dir>: A is the GUI's user; B is A's friend and shares a provider with A; C is a stranger.
// check <run-dir>: what the GUI did is on the server.
import { ok } from "node:assert/strict";
import { readFileSync, writeFileSync } from "node:fs";
import { befriend, createMockProvider, createShare, listed, newUser, PRICED_MODEL, UNPRICED_MODEL, type User } from "../e2e/helpers";

const [mode, run] = process.argv.slice(2);
const state = `${run}/seed.json`;

if (mode === "seed") {
  const [a, b, c] = [await newUser(), await newUser(), await newUser()];
  await befriend(b, a);
  const models = [PRICED_MODEL, UNPRICED_MODEL];
  const lent = await createMockProvider(b, models);
  await createShare(b, lent.provider.id, a, { models });
  writeFileSync(state, JSON.stringify({ a, b, c }), { mode: 0o600 });
  const env = [`TOKEN_SPLITWISE_API_KEY=${a.key}`, `TOKEN_SPLITWISE_SESSION_TOKEN=${a.session.bearer}`, `GUI_HOST_C_HANDLE=${c.handle}`];
  writeFileSync(`${run}/seed.env`, `${env.join("\n")}\n`, { mode: 0o600 });
  console.log(`gui-host: seeded A=${a.handle} B=${b.handle} C=${c.handle}`);
} else if (mode === "check") {
  const { a, b, c }: Record<"a" | "b" | "c", User> = JSON.parse(readFileSync(state, "utf8"));
  const incoming = await listed(c, "/friend-requests?direction=incoming");
  ok(
    incoming.some((r) => r.from.id === a.id && r.status === "pending"),
    `C has no pending friend request from A: ${JSON.stringify(incoming)}`,
  );
  console.log("ok   server: C has a pending friend request from A");
  const friends = await listed(a, "/friends");
  ok(
    friends.some((f) => f.user.id === b.id),
    "B is no longer A's friend, though the remove-friend confirm was cancelled",
  );
  console.log("ok   server: B is still A's friend after the cancelled remove");
} else {
  throw new Error(`usage: seed.ts seed|check <run-dir>, got ${mode}`);
}
// The helpers' shared mock upstream keeps the event loop alive.
process.exit(0);
