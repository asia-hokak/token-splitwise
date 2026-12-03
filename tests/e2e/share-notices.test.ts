import { describe, expect, test } from "bun:test";
import { BASE, TEST_TIMEOUT_MS, call, displayName, friendsPair, lend, listed, must, poll, type Json, type User } from "./helpers";

// Notifications may be written after the response, so an absence is only checked after this wait.
const QUIET_MS = 1_000;
const REVOKED = "Share revoked";

async function shareChanged(user: User, shareId: string): Promise<Json[]> {
  return (await listed(user, "/notifications"))
    .filter((n) => n.kind === "share_changed" && n.subject?.type === "share" && n.subject.id === shareId)
    .map((n) => ({ title: n.title, body: n.body }));
}

async function expectTold(shareId: string, told: [User, Json[]][]): Promise<void> {
  const read = () => Promise.all(told.map(([user]) => shareChanged(user, shareId)));
  await poll(
    `share_changed about share ${shareId} for every recipient`,
    read,
    (lists) => lists.every((list, i) => list.length >= told[i][1].length),
  );
  await Bun.sleep(QUIET_MS);
  expect(await read()).toEqual(told.map(([, notices]) => notices));
}

describe.skipIf(!BASE)("share_changed notices", () => {
  test(
    "a lender ending the friendship tells the borrower their share ended, and the lender gets nothing",
    async () => {
      const p = await friendsPair();
      const model = "e2e-notice-unfriend-lender";
      const lent = await lend(p, [model], { models: [model] });
      must(await call("DELETE", `/friends/${p.borrower.id}`, { session: p.lender.session }), 204, "lender unfriends");

      const body = `You and ${await displayName(p.lender)} are no longer friends, so your share of ${lent.provider.display_name} ended.`;
      await expectTold(lent.share.id, [
        [p.borrower, [{ title: REVOKED, body }]],
        [p.lender, []],
      ]);
    },
    TEST_TIMEOUT_MS,
  );

  test(
    "a borrower ending the friendship tells the lender their share with them ended, and the borrower gets nothing",
    async () => {
      const p = await friendsPair();
      const model = "e2e-notice-unfriend-borrower";
      const lent = await lend(p, [model], { models: [model] });
      must(await call("DELETE", `/friends/${p.lender.id}`, { session: p.borrower.session }), 204, "borrower unfriends");

      const body = `${await displayName(p.borrower)} ended your friendship, so your share of ${lent.provider.display_name} with them ended.`;
      await expectTold(lent.share.id, [
        [p.lender, [{ title: REVOKED, body }]],
        [p.borrower, []],
      ]);
    },
    TEST_TIMEOUT_MS,
  );
});
