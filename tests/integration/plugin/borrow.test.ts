import { beforeAll, describe, expect, test } from "bun:test";
import {
  type Json,
  type Pair,
  PRICED_MODEL,
  TEST_TIMEOUT_MS,
  call,
  createMockProvider,
  friendsPair,
  lend,
  must,
  nano,
} from "../../e2e/helpers";
import { modelRows, selectOptions, slash } from "./helpers";

const ASK_MODEL = "plugin-borrow-ask";
const DAY_MS = 86_400_000;

describe.skipIf(!process.env.TS_E2E_BASE_URL)("/borrow against the server", () => {
  let pair: Pair;
  let shared: Json;
  let unshared: Json;

  beforeAll(async () => {
    pair = await friendsPair();
    ({ provider: shared } = await lend(pair, [PRICED_MODEL], { models: [PRICED_MODEL] }));
    ({ provider: unshared } = await createMockProvider(pair.lender, [ASK_MODEL]));
  });

  test(
    "lists the shared provider as ready with its model named as /models shows it, and the unshared one as Ask",
    async () => {
      const tui = await slash(pair.borrower, "borrow", [shared.display_name]);

      const footers = Object.fromEntries(selectOptions(tui.shown, "Shared with you").map((o) => [o.title, o.footer]));
      expect(footers).toEqual({ [shared.display_name]: "ready", [unshared.display_name]: "Ask" });
      const ready = tui.shown.at(-1);
      expect(ready?.kind).toBe("alert");
      expect(ready?.title).toBe(`${shared.display_name} is ready to use`);
      expect(ready?.message).toContain(`Pick it in /models:\n  ${PRICED_MODEL} · ${pair.lender.handle}'s ${shared.display_name}\n`);
    },
    TEST_TIMEOUT_MS,
  );

  test(
    "Ask lists a model with no display name by its id alone, and with a USD limit creates a pending request the lender sees with the same terms",
    async () => {
      const asked = Date.now();
      const tui = await slash(pair.borrower, "borrow", [unshared.display_name, "All models", "7 days", "2.50", true]);
      expect(tui.toasts.map((t) => t.title)).toEqual(["Request sent"]);
      expect(modelRows(tui.shown)).toEqual([{ title: ASK_MODEL, description: undefined }]);

      const incoming = must(
        await call("GET", "/share-requests?direction=incoming&status=pending", { session: pair.lender.session }),
        200,
        "list incoming requests",
      ).items;
      expect(incoming).toHaveLength(1);
      const [request] = incoming;
      expect(request.requester.id).toBe(pair.borrower.id);
      expect(request.provider_id).toBe(unshared.id);
      expect(request.terms.models).toEqual([ASK_MODEL]);
      expect(nano(request.terms.usd_limit)).toBe(2_500_000_000n);
      const ends = Date.parse(request.terms.ends_at);
      expect(ends).toBeGreaterThanOrEqual(asked + 7 * DAY_MS - 1_000);
      expect(ends).toBeLessThanOrEqual(Date.now() + 7 * DAY_MS + 1_000);

      const again = await slash(pair.borrower, "borrow", [undefined]);
      expect(selectOptions(again.shown, "Shared with you").find((o) => o.title === unshared.display_name)?.footer).toBe("requested");
    },
    TEST_TIMEOUT_MS,
  );
});
