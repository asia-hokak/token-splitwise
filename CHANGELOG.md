# Changelog

The format follows [Keep a Changelog 1.1.0](https://keepachangelog.com/en/1.1.0/), and the
project uses [Semantic Versioning](https://semver.org/spec/v2.0.0.html).

## [Unreleased]

### Added

- **Deploy:** `deploy/backup.sh` writes a dated, owner-only database dump after checking it
  with `pg_restore --list`, and restores one while the server is stopped. `deploy/README.md`
  explains that restoring needs the same `TS_CREDENTIAL_ENCRYPTION_KEY`, so the key must be
  backed up separately from the dumps.
- **Dashboard, OpenCode plugin:** a borrower now sees which group their own share requests
  were made for: in Borrow's requests table, and in `/borrow` for pending and countered
  requests. Accepting a group counter-offer in the dashboard says the whole group gets access.
- **Server, auth:** `POST /api/auth/logout-all` revokes every session, or every other one with
  `keep_current`, and `POST /api/me/password` revokes the other sessions and shares login's
  rate limit. A user keeps at most 50 sessions, a new one evicting the oldest, and 25 active
  API keys, with 409 `conflict` on the 26th.
- **Dashboard:** Settings can log out other sessions and change the password, and says a
  user may have at most 25 API keys when creating one more is refused. Lend flags a provider
  with no usable credential and opens its edit dialog at the API key field.
- **OpenCode plugin:** `/lend` flags a provider with no usable credential, in the provider
  list and in the share confirmation.
- **Server, proxy:** `/v1` errors that a retry cannot fix carry `x-should-retry: false`, so
  OpenAI-compatible clients such as OpenCode do not retry them: 400, 402, 403, 404, and 502
  `credential_unavailable` or `upstream_blocked`. 429 `rate_limited` and
  `upstream_rate_limited`, and 502 `upstream_error`, stay retryable.
- **SDK:** `formatUsd(nano, { fractionDigits: 'exact' })` shows every significant fraction
  digit, at least 2, without rounding.
- **Tests and CI, Deploy:** CI's new `black-box` job and a `black-box` gate in
  `deploy/release-check.sh` run the e2e, integration, security and performance suites
  under `tests/` through `tests/scripts/gate.sh`.

### Changed

- **Dashboard:** form dialogs and inline forms load only when opened or shown, so Borrow,
  Lend, Splitwise and Settings each load about 40 kB (gzip) less on first visit.
- **Server, proxy:** `/v1` error messages, including those in stream error events and the
  401 for a missing or invalid API key, 429 `rate_limited` and 500 `internal`, are plain
  sentences that say what to do next. Error codes, statuses and headers are unchanged, and
  the management API keeps its wording.
- **Server, notifications:** `/api/events` delivers each notification at least once: one can
  arrive up to 10 seconds out of id order, and after a reconnect one already received can
  arrive again. Clients deduplicate by notification id, as the dashboard and the OpenCode
  plugin now do.

### Removed

- **SDK:** `addMoney` and `compareMoney`, and the type exports `paths`, `ClientAuth`,
  `ClientOptions`, `Event` and `FormatUsdOptions`, are no longer exported.

### Fixed

- **Server, proxy:** a stored credential the server's key cannot decrypt, for example after a
  restore under another `TS_CREDENTIAL_ENCRYPTION_KEY`, gets 502 `credential_unavailable`
  instead of 500. Nothing is sent upstream, no usage is recorded and the reservation is
  released. The server checks every stored credential at startup and logs one error with the
  count; such providers report `credential_set` false until the credential is re-entered.
- **Server, proxy:** a stream stopped because its share was revoked, its provider deleted,
  the share expired or its USD limit ran out now ends with `share_revoked`, `share_expired` or
  `limit_exhausted`, as the contract says, instead of `request_cancelled`.
- **Server, proxy:** a member removed from a group, or leaving it, now has in-flight requests
  on the group's shares cancelled. A stream ends with a `share_revoked` event; a
  non-streaming request gets 502 `upstream_error`. Other members' requests continue.
- **Dashboard:** lists no longer stay stale after a change: Lend's incoming requests refetch
  after a provider is deleted or when accepting, declining or countering fails; Borrow's lists
  refetch when asking or answering a counter-offer fails; friend balances in Settings refetch
  after a settlement is proposed or decided, or on a `settlement_decided` event.
- **Dashboard:** the delete-provider dialog says that borrowers' in-flight requests are
  cancelled and the provider's open share requests are declined.
- **Dashboard:** after the event stream reconnects, every list an event can change is
  refetched, not only notifications, so changes made while it was down appear.
- **Dashboard:** Lend's incoming requests table fits at 1280px, with Decline in view.
- **Dashboard:** a request rejected with 400 `validation_failed` now names each rejected
  field and why, for example `Ends at: must be in the future.`, instead of `request
  validation failed`. The provider dialog, which shows these next to their fields, no longer
  repeats a generic message above them.
- **SDK:** event timestamps with an impossible date (such as `2024-04-31`) or hour 24 are
  rejected instead of rolled over.
- **Server, notifications:** a notification that commits late, after one with a higher id
  was already streamed, is still sent on `/api/events` if its id is within 10 seconds of
  that one. Before, it was stored and listed but its live event never came.
- **Server, notifications:** each `/api/events` write has a 30-second deadline, and a write
  that misses it ends the stream. Before, a client that kept the stream open but stopped
  reading could hold it forever: it outlived logout or a password change and held shutdown
  for its full grace period.
- **Dashboard:** a page that crashes shows a page error with Try again inside the app,
  sidebar intact, instead of a session error that blanked the whole app. The error's own
  message is never shown.
- **Dashboard:** Escape no longer closes the dialog that shows a new API key once, so the
  key cannot be lost before it is copied. Done and the close button still close it.
- **Dashboard:** the friend and group pickers fail at once when a list is longer than 20
  pages, instead of retrying it twice, 60 requests in all, before showing the error.
- **Dashboard:** a notification the event stream delivers again gets one toast and one
  round of refetches.
- **Dashboard:** a sign-in or sign-up `redirect` whose path decodes to `//host` or holds a
  backslash, such as `/%2F%2Fevil.example` or `/%5Cevil.example`, is refused, so a later
  decode cannot turn it into a redirect to another origin. A double-encoded slash or
  backslash, or a malformed escape, is refused too; a refused value goes to the home page,
  as before.
- **Dashboard:** Borrow refreshes after removing a member from a group or accepting a
  friend request, instead of showing the old rows until its next refetch.
- **OpenCode plugin:** a notification the event stream delivers again, for example after a
  reconnect, is toasted once.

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
