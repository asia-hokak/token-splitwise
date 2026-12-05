import { beforeAll, describe, expect, test } from "bun:test";
import {
  BASE,
  INPUT_TOKEN_NANO,
  type Json,
  PRICED_MODEL,
  type Pair,
  TEST_TIMEOUT_MS,
  borrowPriced,
  call,
  chat,
  createGroup,
  createMockProvider,
  createShare,
  expectRejected,
  friendsPair,
  getShare,
  listed,
  mockUpstream,
  must,
  nano,
  poll,
  sendShareRequest,
  upstreamCalls,
  usd,
} from "../../e2e/helpers";
import { PAGE_LIMIT } from "../../../src/opencode-plugin/src/format";
import { modelRows, selectOptions, slash } from "./helpers";

const SHARE_MODEL = "plugin-lend-share";
const ASK_MODEL = "plugin-lend-ask";
const COUNTER_MODEL = "plugin-lend-counter";
const PAGED_MODEL = "plugin-lend-paged";
const OPENCODE_MODEL = "plugin-lend-opencode";
const DAY_MS = 86_400_000;

describe.skipIf(!BASE)("/lend against the server", () => {
  let pair: Pair;
  let borrowerName: string;

  const shares = () => listed(pair.lender, "/shares");
  const shareStatus = async (id: string) => (await getShare(pair.lender, id)).status;

  const askFor = async (providerId: string, terms: Json): Promise<Json> =>
    must(await sendShareRequest(pair.borrower, providerId, terms), 201, "ask for access");
  const outgoing = async (id: string): Promise<Json> => (await listed(pair.borrower, "/share-requests?direction=outgoing")).find((r) => r.id === id);
  const askedTerms = (models: string[]) => ({
    ends_at: new Date(Date.now() + 2 * DAY_MS).toISOString(),
    models,
    usd_limit: { amount: "3", currency: "USD" },
  });

  beforeAll(async () => {
    pair = await friendsPair();
    borrowerName = `E2E ${pair.borrower.handle}`;
  });

  test(
    "shares a provider (auto, $1.50, 7 days), listing a model with no display name by its id alone, then pauses and resumes it",
    async () => {
      const { provider } = await createMockProvider(pair.lender, [SHARE_MODEL]);
      const shared = Date.now();
      const created = await slash(pair.lender, "lend", [
        "Share a provider",
        provider.display_name,
        borrowerName,
        "All models",
        "7 days",
        "1.50",
        "Right away",
        true,
      ]);
      expect(created.toasts.map((t) => t.title)).toEqual(["Shared"]);
      expect(modelRows(created.shown)).toEqual([{ title: SHARE_MODEL, description: undefined }]);

      const mine = (await shares()).filter((s) => s.provider.id === provider.id);
      expect(mine).toHaveLength(1);
      const [share] = mine;
      expect(share.grantee).toMatchObject({ type: "user", id: pair.borrower.id });
      expect(share.approval_mode).toBe("auto");
      expect(share.status).toBe("active");
      expect(share.terms.models).toEqual([SHARE_MODEL]);
      expect(nano(share.terms.usd_limit)).toBe(1_500_000_000n);
      const ends = Date.parse(share.terms.ends_at);
      expect(ends).toBeGreaterThanOrEqual(shared + 7 * DAY_MS - 1_000);
      expect(ends).toBeLessThanOrEqual(Date.now() + 7 * DAY_MS + 1_000);

      const row = `${provider.display_name} → ${borrowerName}`;
      const paused = await slash(pair.lender, "lend", ["Your shares", row, "Pause"]);
      expect(paused.toasts.map((t) => t.message)).toEqual([`${row} is now paused.`]);
      expect(await shareStatus(share.id)).toBe("paused");

      await slash(pair.lender, "lend", ["Your shares", row, "Resume"]);
      expect(await shareStatus(share.id)).toBe("active");
    },
    TEST_TIMEOUT_MS,
  );

  test(
    "accepting a borrower's request gives them an active share on the asked terms",
    async () => {
      const { provider } = await createMockProvider(pair.lender, [ASK_MODEL]);
      const terms = askedTerms([ASK_MODEL]);
      const request = await askFor(provider.id, terms);

      const answered = await slash(pair.lender, "lend", [
        "Requests for access",
        `${provider.display_name} · asked by ${borrowerName}`,
        "Accept",
      ]);
      expect(answered.toasts.map((t) => t.title)).toEqual(["Request accepted"]);

      expect((await outgoing(request.id))?.status).toBe("accepted");
      const granted = (await shares()).filter((s) => s.provider.id === provider.id);
      expect(granted).toHaveLength(1);
      expect(granted[0].grantee.id).toBe(pair.borrower.id);
      expect(granted[0].status).toBe("active");
      expect(granted[0].terms.models).toEqual([ASK_MODEL]);
      expect(nano(granted[0].terms.usd_limit)).toBe(3_000_000_000n);
      expect(Date.parse(granted[0].terms.ends_at)).toBe(Date.parse(terms.ends_at));
    },
    TEST_TIMEOUT_MS,
  );

  test(
    "declining a borrower's request leaves no share and no access",
    async () => {
      const { provider, credential } = await createMockProvider(pair.lender, [ASK_MODEL]);
      const request = await askFor(provider.id, askedTerms([ASK_MODEL]));
      const mock = await mockUpstream();

      const answered = await slash(pair.lender, "lend", [
        "Requests for access",
        `${provider.display_name} · asked by ${borrowerName}`,
        "Decline",
        "Decline request",
      ]);
      expect(answered.shown.at(-1)?.options?.map((o) => o.title)).toEqual(["Cancel", "Decline request"]);
      expect(answered.toasts.map((t) => t.title)).toEqual(["Request declined"]);

      expect((await outgoing(request.id))?.status).toBe("declined");
      expect((await shares()).filter((s) => s.provider.id === provider.id)).toEqual([]);
      expectRejected(await chat(pair.borrower.key, `${provider.id}/${ASK_MODEL}`), 404, "not_found");
      expect(upstreamCalls(mock, credential)).toEqual([]);
    },
    TEST_TIMEOUT_MS,
  );

  test(
    "countering a borrower's request records the lender's terms, and the borrower accepting them shares on those terms",
    async () => {
      const { provider } = await createMockProvider(pair.lender, [ASK_MODEL, COUNTER_MODEL]);
      const request = await askFor(provider.id, askedTerms([ASK_MODEL, COUNTER_MODEL]));
      const countered = Date.now();

      const answered = await slash(pair.lender, "lend", [
        "Requests for access",
        `${provider.display_name} · asked by ${borrowerName}`,
        "Propose different terms",
        COUNTER_MODEL,
        "7 days",
        "1.25",
      ]);
      expect(answered.toasts.map((t) => t.title)).toEqual(["Terms sent"]);

      const pending = await outgoing(request.id);
      expect(pending.status).toBe("countered");
      expect(pending.counter_terms.models).toEqual([COUNTER_MODEL]);
      expect(nano(pending.counter_terms.usd_limit)).toBe(1_250_000_000n);
      const ends = Date.parse(pending.counter_terms.ends_at);
      expect(ends).toBeGreaterThanOrEqual(countered + 7 * DAY_MS - 1_000);
      expect(ends).toBeLessThanOrEqual(Date.now() + 7 * DAY_MS + 1_000);
      expect((await shares()).filter((s) => s.provider.id === provider.id)).toEqual([]);

      const accepted = must(
        await call("POST", `/share-requests/${request.id}/accept`, { session: pair.borrower.session }),
        200,
        "accept counter",
      );
      const share = await getShare(pair.borrower, accepted.share_id);
      expect(share.status).toBe("active");
      expect(share.terms.models).toEqual([COUNTER_MODEL]);
      expect(nano(share.terms.usd_limit)).toBe(1_250_000_000n);
      expect(Date.parse(share.terms.ends_at)).toBe(ends);
    },
    TEST_TIMEOUT_MS,
  );

  test(
    "Modify raises the USD limit of an exhausted share: it is active again, keeps its other terms, and serves requests",
    async () => {
      const { provider } = await createMockProvider(pair.lender, [PRICED_MODEL]);
      const endsAt = new Date(Date.now() + 2 * DAY_MS).toISOString();
      const limit = 1_000_000_000n;
      const terms = { models: [PRICED_MODEL], ends_at: endsAt, usd_limit: usd(limit), request_limit: 100, max_output_tokens: 16 };
      const share = await createShare(pair.lender, provider.id, pair.borrower, terms);
      await borrowPriced(pair.borrower, share.id, { prompt_tokens: Number(limit / INPUT_TOKEN_NANO), completion_tokens: 0 });
      await poll("share exhausted", () => shareStatus(share.id), (status) => status === "exhausted");

      const row = `${provider.display_name} → ${borrowerName}`;
      const modified = await slash(pair.lender, "lend", ["Your shares", row, "Modify", "All models", "Keep current end", "20", true]);
      expect(modified.toasts.map((t) => t.title)).toEqual(["Share updated"]);
      expect(modified.toasts[0]?.message).toStartWith(`${row} is now active: `);

      const after = await getShare(pair.lender, share.id);
      expect(after.status).toBe("active");
      expect(nano(after.terms.usd_limit)).toBe(20_000_000_000n);
      expect(Date.parse(after.terms.ends_at)).toBe(Date.parse(endsAt));
      expect(after.terms).toMatchObject({ models: [PRICED_MODEL], request_limit: 100, max_output_tokens: 16 });
      must(await chat(pair.borrower.key, `${share.id}/${PRICED_MODEL}`), 200, "chat after Modify");
    },
    TEST_TIMEOUT_MS,
  );

  test(
    "offers a group from past the first page of groups, and shares with it",
    async () => {
      const target = await createGroup(pair.lender, [pair.borrower], "Plugin lend oldest group");
      for (let i = 0; i < PAGE_LIMIT; i++) await createGroup(pair.lender, [], `Plugin lend group ${i}`);
      expect((await listed(pair.lender, "/groups")).map((g) => g.id)).not.toContain(target.id);
      const { provider } = await createMockProvider(pair.lender, [PAGED_MODEL]);

      const shared = await slash(pair.lender, "lend", [
        "Share a provider",
        provider.display_name,
        target.name,
        "All models",
        "7 days",
        "1.50",
        "Right away",
        true,
      ]);
      const title = `Share ${provider.display_name} with`;
      expect(selectOptions(shared.shown, title).filter((o) => o.category === "Groups")).toHaveLength(PAGE_LIMIT + 1);
      expect(shared.toasts.map((t) => t.title)).toEqual(["Shared"]);

      const mine = (await shares()).filter((s) => s.provider.id === provider.id);
      expect(mine.map((s) => s.grantee)).toEqual([expect.objectContaining({ type: "group", id: target.id })]);
    },
    TEST_TIMEOUT_MS,
  );

  test(
    "registers an OpenCode API key on the server and shares it; a second run reuses it without sending the key",
    async () => {
      const mock = await mockUpstream();
      // The server exempts the mock's host:port from its https rule; the plugin wants https.
      const baseURL = `${mock.url.replace(/^http:/, "https:")}/v1`;
      const key = `mock-cred-${crypto.randomUUID()}`;
      const name = `OpenCode GLM ${crypto.randomUUID().slice(0, 6)}`;
      const opencode = {
        credentials: [],
        providers: [
          {
            id: "team-glm",
            name,
            activation: "enabled",
            package: "@opencode/ai/providers/openai-compatible",
            settings: { baseURL, apiKey: key, provider: "team-glm" },
          },
        ],
        models: [{ id: OPENCODE_MODEL, modelID: OPENCODE_MODEL, providerID: "team-glm", type: "chat", name: "GLM", enabled: true }],
      };
      const visible = (run: { shown: unknown; toasts: unknown }) => JSON.stringify({ shown: run.shown, toasts: run.toasts });
      const registered = async () => (await listed(pair.lender, "/providers")).filter((p) => p.display_name === name);

      const first = await slash(
        pair.lender,
        "lend",
        ["Share a provider from OpenCode", name, "Continue", true, borrowerName, "All models", "7 days", "", "Right away", true],
        { opencode },
      );
      expect(first.toasts.map((t) => t.title)).toEqual(["Provider registered", "Shared"]);
      expect(visible(first)).not.toContain(key);
      const [provider, ...extra] = await registered();
      expect(extra).toEqual([]);
      expect(provider).toMatchObject({
        kind: "openai_compatible",
        base_url: baseURL,
        visibility: "private",
        subscription: false,
        credential_set: true,
        models: [{ id: OPENCODE_MODEL }],
      });
      const shared = (await shares()).filter((s) => s.provider.id === provider.id);
      expect(shared.map((s) => s.grantee.id)).toEqual([pair.borrower.id]);

      const again = await slash(pair.lender, "lend", ["Share a provider from OpenCode", name, true, undefined], { opencode });
      expect(again.shown.find((s) => s.title === "Already registered")?.message).toContain(name);
      expect(again.shown.at(-1)?.title).toBe(`Share ${name} with`);
      expect(visible(again)).not.toContain(key);
      expect((await registered()).map((p) => p.id)).toEqual([provider.id]);
    },
    TEST_TIMEOUT_MS,
  );
});
