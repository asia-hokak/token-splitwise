# Changelog

The format follows [Keep a Changelog 1.1.0](https://keepachangelog.com/en/1.1.0/), and the
project uses [Semantic Versioning](https://semver.org/spec/v2.0.0.html).

## [Unreleased]

## [0.1.3] - 2026-12-04

### Security

- **Server:** a `/v1/chat/completions` body is now read in one pass and capped at 10000
  messages, 1000 content parts in a message and 20000 in all, with 400
  `validation_failed` past any cap. A 10 MiB body of empty messages previously cost about
  3.8 s of CPU and 2.6 GB of memory before it was rejected; it is now refused in under
  100 ms using about 12 MB.
- **Server:** one proxied request now ends after `TS_UPSTREAM_MAX_DURATION` (default `60m`),
  as a 502 or an SSE `upstream_error` event, even when the upstream keeps sending
  keep-alives. Such a stream previously held its in-flight slot forever. A value without a
  unit, or one that is not positive, stops the server at startup.
- **Server:** an upstream response whose headers total more than 64 KiB is refused with 502
  `upstream_error`.

## [0.1.2] - 2026-12-04

### Fixed

- **Deploy:** Compose caps the server's container log at five 10 MB files. The server logs
  one line per request, and Docker's `json-file` default never rotates, so the log could
  grow until the disk filled. The server now always uses `json-file`, overriding the Docker
  daemon's default log driver, as `deploy/README.md` notes.
- **OpenCode plugin:** asking in `/borrow` for a provider shared with you through a group no
  longer fails with 400 `validation_failed`, or, if you are also the owner's friend, sends a
  request for you alone. The ask now sends the group, and its confirmation names the group.
  Asking through a friend is unchanged.

## [0.1.1] - 2026-12-04

### Fixed

- **Dashboard:** asking for a provider shared with you through a group no longer fails with
  400 `validation_failed`. Borrow's Ask dialog now sends the group and says that, if
  accepted, the share goes to the whole group. Asking through a friend is unchanged.
- **Dashboard:** in browsers without a native date picker, a typed date that does not exist,
  such as `2026-02-30`, in the Ask, Share or Counter dialog is now an error on Starts on or
  Ends on. Before, it was sent as the next real date (2 March) or the dialog failed.
- **Server, proxy:** `/v1` requests still running when the server is stopped are cancelled 5
  seconds into the shutdown and booked before it exits, instead of being lost when the
  process ends mid-request. Each is recorded as unresolved usage and its whole reservation
  counts against the share's USD limit, as for any request cut short. Before, nothing was
  recorded and the reservation was cleared at the next start.
- **Server:** a `TS_PUBLIC_URL` with its scheme's default port, such as `https://host:443`,
  no longer makes every dashboard request that changes something, sign-in included, fail
  with 403. Browsers leave the default port out of `Origin`, so `:443` on `https` and `:80`
  on `http` are now dropped from `TS_PUBLIC_URL` and `TS_ALLOWED_ORIGINS`.
- **Deploy:** Compose gives the server 20 seconds to stop (`stop_grace_period`), not 10, so
  Docker no longer kills it before its 15-second shutdown books in-flight `/v1` requests.

## [0.1.0] - 2026-12-04

First release. Users register LLM providers, share them with friends or groups under
limits, and settle the USD cost of borrowed requests.

### Added

- **Contract:** `contracts/openapi.yaml` 0.1.0 defines the management API under `/api`, the
  `/api/events` stream, the OpenAI-compatible proxy under `/v1`, and `/healthz`. USD amounts
  are exact decimal strings: up to 9 integer digits in requests, 10 in responses.
- **Server:** one Go binary serves every contract operation, the compiled dashboard and
  `/healthz`. It applies migrations at startup, and `server healthcheck` probes it.
- **Server, accounts:** registration, cookie sessions for the dashboard, bearer sessions for
  the plugin, `tsk_` proxy keys, friends and groups.
- **Server, sharing:** providers of kind `anthropic`, `openai` or `openai_compatible`; shares
  to a friend or group with allowed models, a time window, and USD or request limits; share
  requests, also on behalf of a group (which the lender sees in both clients), with accept,
  decline and counter-offer.
- **Server, proxy:** `/v1/chat/completions` and `/v1/models` with a `tsk_` key, streaming or
  not. Anthropic responses are translated to the OpenAI shape. Revoking or expiring a share
  cancels its in-flight requests.
- **Server, accounting:** each request is priced in nano-USD against dated rate cards, and
  borrowed use is posted to an append-only ledger. A request cut short stays unresolved and
  its whole reservation counts against the share's USD limit. Balances net per
  counterparty; settlements move them only once the recipient confirms.
- **Server, notifications:** stored per user and streamed on `/api/events`, with replay
  after `Last-Event-ID`.
- **Dashboard:** sign-in and sign-up; Borrow (shared providers, access requests), Lend
  (providers, shares, incoming requests), Splitwise (balances, expenses, usage, settle up),
  Notifications (updated live from `/api/events`) and Settings (profile, API keys, friends,
  groups) pages; Catppuccin Latte and Mocha themes.
- **OpenCode plugin:** provider `token-splitwise` with the models from `/v1/models`;
  `/borrow` to request access; `/lend` to share providers, manage shares and answer requests;
  `/splitwise` for balances, expenses and settlements, with exact amounts; server
  notifications as toasts. New shares appear in `/models` within about 30 seconds, with no
  restart.
- **SDK:** typed client generated from the contract, bigint money helpers over the int64
  nano-USD range, and an `/api/events` reader that reconnects and resumes.
- **Deploy:** `deploy/Dockerfile` and `deploy/compose.yaml` (server and PostgreSQL 18, with
  health checks; the server capped at 1 GiB of memory and 256 pids); optional TLS through
  `deploy/compose.tls.yaml` with a read-only certificate mount; `deploy/release-check.sh`
  runs every gate and a Compose smoke test on a clean checkout.
- **Tests and CI:** black-box e2e, security, performance, contract and SDK suites run by
  `tests/scripts/gate.sh`, one fresh server per test file. CI runs Go, Bun and secret-scan
  gates and a Compose smoke test.

### Security

- Upstream credentials are encrypted with AES-256-GCM and never returned. Passwords are
  hashed with argon2id, and session tokens and proxy keys with SHA-256.
- `openai_compatible` base URLs must be https and resolve to public addresses. This is
  checked again when the server connects.
- Session cookies are `HttpOnly`, `Secure` and `SameSite=Strict`. A login, or a write sent
  with the cookie, from an origin that is not allow-listed is refused. The proxy ignores
  cookies.
- Registration, login, friend requests, share requests and proxy calls are rate-limited, and
  each user may create 60 shares and 60 settlements an hour. IPv6 clients are keyed by /56,
  and a full limiter evicts its least recently used key.
- `/v1` allows 16 requests in flight per user and 512 in total. `/api/events` allows 5
  streams per user and ends a stream within a minute of its session ending.
- Request bodies must arrive within 30 seconds (2 minutes on `/v1`), and a login waits at
  most 2 seconds for a password-hashing slot.
- Expired sessions and idempotency keys older than 24 hours are purged every 10 minutes.
- SDK and plugin bearer requests refuse redirects.
- Prompts and responses are not stored; `TS_PERSIST_REQUEST_BODIES=true` stops startup.
- With `TS_TLS_CERT_FILE` and `TS_TLS_KEY_FILE`, the server serves HTTPS (TLS 1.2 minimum)
  with HSTS.
- Containers run as non-root with a read-only filesystem and no capabilities. The database
  is on an internal network with no published port.

### Known limitations

- Plain HTTP must stay on loopback: publishing elsewhere needs `deploy/compose.tls.yaml` or a
  TLS reverse proxy. The certificate is read once at startup, so restart after renewal.
- A member removed from a group keeps any stream already in flight on its shares; new
  requests are refused.
- There is no logout from all sessions and no password change, and sessions and API keys
  per user are not capped.
- A share's `spent_nano` can exceed its priced usage, because unpriced requests charge their
  whole reservation to it.
- A client that cancels while the request is being written upstream may have its
  reservation released instead of held (that one reservation at most).
- A non-streaming `/v1` request that the server cancels (share revoked or expired) gets 502
  `upstream_error`; the contract has no closer code.
- Admission counts 50,000 tokens per image or file part, which can undershoot for
  multi-page PDFs. Output caps and holding interrupted reservations bound the overshoot.
- The dashboard's CSP blocks the style a dialog injects (react-remove-scroll-bar): each
  dialog logs a `style-src-elem` violation, and the page scrollbar stays visible behind it.
- Providers cannot be registered from the plugin; use the dashboard.
- Only Anthropic API models have built-in rate cards, and no endpoint adds others. Usage of
  other models stays unpriced and creates no debt. A USD-limited share refuses them with
  403 `pricing_unavailable`.
- `TS_CREDENTIAL_ENCRYPTION_KEY` cannot be rotated, and no license has been chosen.

### Install and upgrade

- Local development: [docs/install.md](docs/install.md). Docker Compose:
  [deploy/README.md](deploy/README.md).
- This is the first release, so there is no upgrade path from earlier versions. A checkout
  that ran Compose from the repository root must pin its volume name first (deploy/README.md,
  "Upgrade").
