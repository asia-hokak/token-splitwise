# Architecture

Status labels: **main** is merged on `main`; **in progress** is committed on an integration
branch but not yet merged; **planned** is not implemented.

The HTTP surface is defined by [`contracts/openapi.yaml`](../contracts/openapi.yaml). Operating
the deployment is covered in [`deploy/README.md`](../deploy/README.md).

## Subsystems

A deployment is one Go server process and one PostgreSQL database ([`deploy/compose.yaml`](../deploy/compose.yaml)).
It has no reverse proxy, cache, queue or orchestrator. PostgreSQL is the only authoritative
store.

| Subsystem | Path | Status |
|---|---|---|
| Server | `src/server/` | main: `cmd/server` serves only `GET /healthz`. It does not open the database yet |
| Dashboard | `src/dashboard/` | main: shell scaffold (layout, sidebar, theming, data table, state components); every page is a placeholder. [`deploy/Dockerfile`](../deploy/Dockerfile) builds it into `/app/dashboard` |
| OpenCode plugin | `src/opencode-plugin/` | main: OpenCode provider `token-splitwise` pointed at `/v1`, its models read from `GET /v1/models` with a `tsk_` key; the server URL must be https unless loopback. Planned: `/borrow`, `/lend`, `/splitwise` and notifications |
| Shared SDK | `src/sdk/` | main: typed client generated from the contract, bigint money helpers, and an `/api/events` reader that resumes with `Last-Event-ID` |
| Schema | `src/server/migrations/` | main: `0001_init.sql`. In progress: `0002` to `0004` |

The server is a modular monolith: one binary, with packages under `src/server/internal/`
calling each other directly and sharing one connection pool. There is no repository layer.
Each package writes its own parameterised SQL.

| Package | Responsibility | Status |
|---|---|---|
| `storage` | pgx pool, `WithTx`, and embedded migrations. `Migrate` applies them in filename order under an advisory lock and rejects an applied file whose checksum changed. Not yet called at startup | main |
| | `InsertNotification`, plus a trigger that sends `NOTIFY ts_notifications` on commit | in progress |
| `accounting` | `Money` (int64 nano-USD), `Price`, `SelectRateCard`, Anthropic rate cards | main |
| | ledger posting, balances, settlements | planned |
| `resource` | AES-256-GCM credential `Sealer`; SSRF `Guard` for upstream base URLs | in progress |
| | providers, shares, share requests, scheduling, quota | planned |
| `proxy` | `ParseChatRequest`; adapters for `openai`, `openai_compatible` and `anthropic` upstreams; SSE relay; usage normalisation | in progress |
| | gateway: key auth, admission, recording | planned |
| `auth` | users (argon2id passwords), sessions, proxy API keys, friends, groups | in progress |
| `management` | `/api` handlers, `/api/events` | planned |

## URL layout

Everything is served from one origin. The contract's default `servers` entry is `/api`, and
`/healthz` and `/v1/*` override it with the root.

| Path | Purpose | Auth | Status |
|---|---|---|---|
| `GET /healthz` | Liveness only, `{"status":"ok"}`. Reports nothing about dependencies | none | main |
| `GET /v1/models`, `POST /v1/chat/completions` | OpenAI-compatible proxy | proxy API key `tsk_...` as bearer | planned |
| `/api/*` | Management API: auth, friends, groups, providers, shares, share requests, borrow, usage, balances, expenses, settlements, notifications | session: httpOnly `ts_session` cookie (dashboard) or bearer token (plugin) | planned |
| `GET /api/events` | SSE, one `Event` per notification. With `Last-Event-ID`, missed notifications are replayed oldest first, then live events stream | session | planned |
| anything else | Compiled dashboard, with an `index.html` fallback | none | planned |

The proxy rejects a session, and the management API rejects a proxy key. A state-changing
request authenticated by cookie must carry an allow-listed `Origin`.

## One proxied request

`POST /v1/chat/completions` takes `model` as `<share_id>/<model>` for a borrowed share, or
`<provider_id>/<model>` for a provider the caller owns.

1. **Authenticate**: `AuthenticateProxyKey` hashes the `tsk_` key with SHA-256 and matches an
   unrevoked `api_keys.key_hash` (in progress; wiring it into `/v1` is planned).
2. **Validate the body**: `ParseChatRequest` requires a non-empty `model` and `messages`. It
   allows only `n: 1`, positive token caps, and `service_tier` `auto` or `default`, so
   nothing is billed at a tier the rate cards do not price (in progress).
3. **Resolve access** (planned): an unknown id or another user's share or provider is 404; a
   paused, revoked or expired share, or a disallowed model, is 403 `share_paused`,
   `share_revoked`, `share_expired` or `model_not_allowed`.
4. **Reserve quota**: the share's remaining USD limit must cover a reservation, otherwise the
   request fails with 402 `limit_exhausted`. The logic is planned. The `shares` columns
   `usd_limit_nano`, `reserved_nano`, `spent_nano` and `max_output_tokens` are on main.
   `Upstream.Do` refuses to run without an output cap, which bounds overshoot (in progress).
5. **Decrypt the credential** with `Sealer.Open` (in progress). The plaintext must never be logged
   or returned.
6. **Call the upstream** with `Upstream.Do` and the client from `NewClient` (in progress). It
   never follows redirects, ignores proxy environment variables, never retries, and dials
   through `Guard.DialContext`, which refuses non-public addresses after DNS resolution.
   Upstream error bodies are discarded; failures surface as `ErrUpstream` (502) or
   `ErrUpstreamRateLimited` (429).
7. **Stream back**: JSON, or SSE flushed per event. Anthropic responses are translated to the
   OpenAI shape. Cancelling the request context cancels the upstream call (in progress). The
   server cancelling active requests on revoke, expiry or exhaustion is planned.
8. **Extract usage** (in progress): adapters map provider usage to the disjoint `TokenUsage`
   categories. Missing usage stays `nil`, never zero; contradictory counts and non-standard
   pricing tiers are flagged.
9. **Price** (main): `SelectRateCard` picks the card in force at request time. `Price` returns
   `resolved` with a cost, or `unresolved_usage` / `unresolved_pricing`.
10. **Record**: write one `usage_events` row keyed by a server-generated unique `request_id`.
    A positive resolved cost between two different users also gets one `ledger_entries` row (borrower
    owes lender). The share's `reserved_nano` and `spent_nano` are updated. The flow is
    planned; the tables are on main.
11. **Notify**: `InsertNotification` writes a notification such as `share_limit_near` inside
    the caller's transaction. A trigger then sends `NOTIFY ts_notifications` on commit, with
    only the recipient's user id as payload (in progress). Calling it from the proxy, and
    `/api/events` listeners that re-read through per-user queries, are planned.

## Accounting invariants

These rules come from the contract and the schema. The schema constraints named here, plus
`Money` and `Price`, are on main. The code that posts usage, ledger rows, balances and
settlements is planned.

- **USD only.** API amounts are exact decimal strings with at most 9 integer and 9 fractional
  digits, never JSON numbers. They are stored as `bigint` nano-USD (1 USD = 10^9). In Go,
  `accounting.Money` wraps an int64 with overflow-checked `Add`/`Sub`. The SDK does its
  arithmetic in `bigint`.
- **Exact pricing.** `Price` sums count × rate-per-million in `math/big`, then divides once
  and rounds half up to the nano-USD.
- **No double counting.** Token categories are disjoint: `input` excludes cache reads and
  writes, and `output` excludes `reasoning`. Provider-specific units such as `cache_write_1h`
  and `web_search_requests` go in `other`.
- **Pricing provenance.** `rate_cards` rows carry `source`, `version` and `effective_from`, and
  are kept for historical valuation. A resolved usage event references its card. Two cards
  tied for the same moment select none, so the request stays unresolved rather than being
  priced arbitrarily.
- **Unresolved is not zero.** Missing usage is `unresolved_usage`. A category with no
  published rate is `unresolved_pricing`. A database CHECK ties `resolved` to having both a
  cost and a rate card. Balances exclude unresolved events and report `unresolved_count`.
- **Own-resource use creates no debt.** A CHECK makes `own_resource` mean borrower = lender,
  and `ledger_entries` rejects debtor = creditor. Own use is still recorded as usage.
- **Idempotent recording.** `usage_events.request_id`, `ledger_entries.usage_event_id` and
  `ledger_entries.settlement_id` are unique, and composite foreign keys force each ledger
  row's parties and amount to match its source row. `ledger_entries` is append-only: a
  trigger rejects UPDATE, DELETE and TRUNCATE. `POST /api/shares`, `/api/share-requests`
  and `/api/settlements` accept `Idempotency-Key`.
- **Reciprocal use offsets.** Ledger rows in both directions between two users net into one
  `BalanceEntry.net` per counterparty.
- **Settlements need confirmation.** The payer proposes a settlement. Only the recipient can
  confirm or reject it, and the proposer gets 403. Balances move only on confirmation.
- **Subscription resources** are valued at the API-equivalent price and flagged
  `subscription_equivalent`. That value is not actual spend.

## Security boundaries

- Upstream credentials are encrypted with AES-256-GCM under `TS_CREDENTIAL_ENCRYPTION_KEY`,
  with the provider id as additional authenticated data and a stored key version (in
  progress). The contract makes them write-only: never returned.
- Proxy API keys and session tokens are stored only as SHA-256 hashes, and passwords as
  argon2id hashes (schema on main, `auth` in progress).
- `openai_compatible` base URLs must be https and resolve to public addresses, checked at
  registration and again at connect time against DNS rebinding (in progress). The only
  exemption is an exact `host:port` in the test-only `TS_UPSTREAM_ALLOW_INSECURE_HOSTS`.
- Prompts and responses are not persisted by default: no table has a column for them, and the
  proxy adapters never log. Body persistence is not implemented, so `TS_PERSIST_REQUEST_BODIES`
  (in `.env.example` and `deploy/compose.yaml`) must stay `false`; the server config rejects `true`
  at startup (in progress).
- The database publishes no port and sits on an `internal` Compose network. The server is
  published on loopback until server-side TLS exists (planned). See
  [`deploy/README.md`](../deploy/README.md).
