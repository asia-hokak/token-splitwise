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
| Server | `src/server/` | main: `cmd/server` opens the database, applies migrations and serves every route below on one listener. `server healthcheck` probes `/healthz` and exits 0 or 1 |
| Dashboard | `src/dashboard/` | main: sign-in, sign-up, Borrow, Lend, Splitwise, Notifications and Settings pages on a cookie session. [`deploy/Dockerfile`](../deploy/Dockerfile) builds it into `/app/dashboard` |
| OpenCode plugin | `src/opencode-plugin/` | main: OpenCode provider `token-splitwise` pointed at `/v1`, its models read from `GET /v1/models` with a `tsk_` key; the server URL must be https unless loopback. TUI commands `/borrow`, `/lend`, `/splitwise` and `/friends`, notification toasts from `/api/events` (also in the desktop app) and the theme report to `PUT /api/me/preferences` use a session token. `/lend` registers providers from OpenCode's credentials with `POST /api/providers`, and the TUI checks every 60 s for a renewed Codex token, which it sends with `PATCH /api/providers/{id}`. The desktop app's window reaches the server only through the plugin's RPC (theme, toasts, dashboard URL), so the session token and the API key stay in the server half: the provider's settings, which OpenCode serves to its clients, hold no key, and a `model.request` hook adds it to each model request |
| Shared SDK | `src/sdk/` | main: typed client generated from the contract, bigint money helpers, and an `/api/events` reader that resumes with `Last-Event-ID` |
| Schema | `src/server/migrations/` | main: `0001` to `0012` |

The server is a modular monolith: one binary, with packages under `src/server/internal/`
calling each other directly and sharing one connection pool. There is no repository layer.
Each package writes its own parameterised SQL.

| Package | Responsibility | Status |
|---|---|---|
| `storage` | pgx pool, `WithTx`, and embedded migrations. `Migrate` runs at startup, applies them in filename order under an advisory lock and rejects an applied file whose checksum changed. `InsertNotification`, plus a trigger that sends `NOTIFY ts_notifications` on commit | main |
| `accounting` | `Money` (int64 nano-USD), `Price`, Anthropic rate cards; `ledger`: rate cards in the database, usage recording, ledger posting, balances, expenses, settlements | main |
| `resource` | AES-256-GCM credential `Sealer`; SSRF `Guard` for upstream base URLs; providers, shares, share requests, borrow listing, admission against limits, expiry sweeper | main |
| `proxy` | `ParseChatRequest`; adapters for `openai`, `openai_compatible` and `anthropic` upstreams; SSE relay; usage normalisation; the `/v1` gateway | main |
| `auth` | users (argon2id passwords), sessions, proxy API keys, friends, groups | main |
| `management` | config, router, middleware (CORS, `Origin` check, rate limits, `Idempotency-Key`), notifications, `/api/events`, dashboard files | main |

## URL layout

Everything is served from one origin. The contract's default `servers` entry is `/api`, and
`/healthz` and `/v1/*` override it with the root.

| Path | Purpose | Auth | Status |
|---|---|---|---|
| `GET /healthz` | Liveness only, `{"status":"ok"}`. Reports nothing about dependencies | none | main |
| `GET /v1/models`, `POST /v1/chat/completions` | OpenAI-compatible proxy | proxy API key `tsk_...` as bearer | main |
| `/api/*` | Management API: auth, friends, groups, providers, shares, share requests, borrow, usage, balances, expenses, settlements, notifications | session: httpOnly `__Host-ts_session` cookie (dashboard) or bearer token (plugin) | main |
| `GET /api/events` | SSE, one `Event` per notification. With `Last-Event-ID`, missed notifications are replayed oldest first, then live events stream | session | main |
| anything else | Compiled dashboard from `TS_DASHBOARD_DIR`, with an `index.html` fallback; 404 when unset | none | main |

The proxy rejects a session, and the management API rejects a proxy key. A state-changing
request authenticated by cookie must carry an allow-listed `Origin`.

## One proxied request

`POST /v1/chat/completions` takes `model` as `<share_id>/<model>` for a borrowed share, or
`<provider_id>/<model>` for a provider the caller owns. Every step below is on main.

1. **Authenticate**: `AuthenticateProxyKey` hashes the `tsk_` key with SHA-256 and matches an
   unrevoked `api_keys.key_hash`.
2. **Validate the body**: `ParseChatRequest` requires a non-empty `model` and `messages`. It
   allows only `n: 1`, positive token caps, and `service_tier` `auto` or `default`, so
   nothing is billed at a tier the rate cards do not price.
3. **Resolve access**: an unknown id or another user's share or provider is 404; a paused,
   revoked, expired or not yet started share, one that must be requested first, a disallowed
   model, or a model with no price under a USD limit is 403 `share_paused`, `share_revoked`,
   `share_expired`, `share_scheduled`, `share_requires_approval`, `model_not_allowed` or
   `pricing_unavailable`.
4. **Reserve quota**: the share's remaining USD limit must cover a reservation, otherwise the
   request fails with 402 `limit_exhausted`. `Upstream.Do` refuses to run without an output
   cap, which bounds overshoot.
5. **Decrypt the credential** with `Sealer.Open`. The plaintext must never be logged
   or returned.
6. **Call the upstream** with `Upstream.Do` and the client from `NewClient`. It
   never follows redirects, ignores proxy environment variables, never retries, and dials
   through `Guard.DialContext`, which refuses non-public addresses after DNS resolution.
   Upstream error bodies are discarded; failures surface as `ErrUpstream` (502) or
   `ErrUpstreamRateLimited` (429). An upstream silent past `TS_UPSTREAM_HEADER_TIMEOUT` or
   `TS_UPSTREAM_IDLE_TIMEOUT` is cut off.
7. **Stream back**: JSON, or SSE flushed per event. Anthropic responses are translated to the
   OpenAI shape. Cancelling the request context cancels the upstream call. Revoking a share,
   its expiry, or exhausting its USD limit cancels its in-flight requests.
8. **Extract usage**: adapters map provider usage to the disjoint `TokenUsage`
   categories. Missing usage stays `nil`, never zero; contradictory counts and non-standard
   pricing tiers are flagged.
9. **Price**: `ledger.LookupRateCard` reads the card in force at request time from
   `rate_cards`. `Price` returns `resolved` with a cost, or `unresolved_usage` /
   `unresolved_pricing`.
10. **Record**: write one `usage_events` row keyed by a server-generated unique `request_id`.
    A positive resolved cost between two different users also gets one `ledger_entries` row (borrower
    owes lender). The share's `reserved_nano` and `spent_nano` are updated in the same
    transaction.
11. **Notify**: crossing a limit writes `share_limit_near` or `share_limit_reached` with
    `InsertNotification` inside the admission or recording transaction. A trigger then sends
    `NOTIFY ts_notifications` on commit, with only the recipient's user id as payload. The
    `/api/events` listener wakes that user's streams, which re-read through per-user queries.

### Errors OpenCode shows

Observed on OpenCode 2.4.1. It shows a `/v1` error's `message` verbatim, so a message is plain
language a user can act on. Before a stream starts, it retries a failure (about 10 attempts
over about 90 s) unless the response carries `x-should-retry: false`, which the server sets
on 400, 402, 403, 404, and 502 `credential_unavailable` or `upstream_blocked`. Once a stream
has started its headers are sent, so a stop event's `type` decides: `permission_denied`
(`share_revoked`, `share_expired`) and `insufficient_quota` (`limit_exhausted`) are final, and
an unrecognised type is retried. It also classifies by message text, so a final message must
not contain "try again", "overloaded", "temporarily unavailable" or "rate limit" (retried),
nor context-length wording such as "too many tokens" or "exceeds the limit of N tokens"
(OpenCode compacts the conversation instead).

## Accounting invariants

These rules come from the contract and the schema. All of them are on main.

- **USD only.** API amounts are exact decimal strings with at most 10 integer digits (9 in
  requests) and 9 fractional digits, never JSON numbers. They are stored as `bigint` nano-USD (1 USD = 10^9). In Go,
  `accounting.Money` wraps an int64 with overflow-checked `Add`/`Sub`. The SDK does its
  arithmetic in `bigint`.
- **Exact pricing.** `Price` sums count × rate-per-million in `math/big`, then divides once
  and rounds half up to the nano-USD.
- **No double counting.** Token categories are disjoint: `input` excludes cache reads and
  writes, and `output` excludes `reasoning`. Provider-specific units such as `cache_write_1h`
  and `web_search_requests` go in `other`.
- **Pricing provenance.** `rate_cards` rows carry `source`, `version` and `effective_from`, and
  are kept for historical valuation. A resolved usage event references its card.
  `UNIQUE (provider_kind, model, effective_from)` rules out two cards tied for the same moment.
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
  with the provider id as additional authenticated data and a stored key version. The
  contract makes them write-only: never returned.
- Proxy API keys and session tokens are stored only as SHA-256 hashes, and passwords as
  argon2id hashes.
- `openai_compatible` base URLs must be https and resolve to public addresses, checked at
  registration and again at connect time against DNS rebinding. The only
  exemption is an exact `host:port` in the test-only `TS_UPSTREAM_ALLOW_INSECURE_HOSTS`.
- Prompts and responses are not persisted by default: no table has a column for them, and the
  proxy adapters never log. Body persistence is not implemented, so `TS_PERSIST_REQUEST_BODIES`
  (in `.env.example` and `deploy/compose.yaml`) must stay `false`; the server config rejects `true`
  at startup.
- The database publishes no port and sits on an `internal` Compose network. The server serves
  HTTPS itself when `TS_TLS_CERT_FILE` and `TS_TLS_KEY_FILE` are both set (TLS 1.2 minimum,
  HSTS). See [`deploy/README.md`](../deploy/README.md).
