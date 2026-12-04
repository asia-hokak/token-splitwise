# Changelog

The format follows [Keep a Changelog 1.1.0](https://keepachangelog.com/en/1.1.0/), and the
project uses [Semantic Versioning](https://semver.org/spec/v2.0.0.html).

## [Unreleased]

### Added

- **Tests and CI:** CI's `go` job runs `govulncheck` and the `bun` job runs
  `bun audit --audit-level=high`; a finding fails the job. CI builds with the exact Go version
  in `deploy/Dockerfile`, and `deploy/release-check.sh`'s `pinned-images` gate fails when they
  differ or when any Postgres reference has a different tag or digest.
- **Deploy:** `deploy/backup.sh` writes a dated, owner-only database dump after checking it
  with `pg_restore --list`, and restores one while the server is stopped. A restore runs in
  one transaction, so one that fails part-way leaves the database as it was.
  `deploy/README.md` explains that restoring needs the same `TS_CREDENTIAL_ENCRYPTION_KEY`,
  so the key must be backed up separately from the dumps, and that a table created after
  the backup with a foreign key into a table in the dump makes a restore fail and roll back.
  After a restore it prints the command that starts the server with the `COMPOSE_FILE`,
  `COMPOSE_ENV_FILES` and `COMPOSE_PROJECT_NAME` it used, and reminds you to add
  `deploy/compose.tls.yaml` on a TLS deployment.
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
  `credential_unavailable` or `upstream_blocked`, and 502 `upstream_error` once the upstream
  may have accepted the request (a timeout, reset or broken response after it was sent, or
  the maximum duration), since a retry could be billed twice. 429 `rate_limited` and
  `upstream_rate_limited`, and `upstream_error` for an upstream error status or before the
  request was sent, stay retryable. The server never retries the upstream itself.
- **SDK:** `formatUsd(nano, { fractionDigits: 'exact' })` shows every significant fraction
  digit, at least 2, without rounding.
- **Tests and CI, Deploy:** CI's new `black-box` job and a `black-box` gate in
  `deploy/release-check.sh` run the e2e, integration, security and performance suites
  under `tests/` through `tests/scripts/gate.sh`.
- **Server, notifications:** `/api/events` accepts `last_event_id` as a query parameter, for
  a client that opens a new EventSource and so cannot send `Last-Event-ID`. It resumes the
  same way. A non-empty `Last-Event-ID` header wins over it, an empty value means no resume,
  and a malformed one is 400 `validation_failed` keyed by the parameter's name.
- **Server, notifications:** accepting a friend request notifies the requester with
  `friend_request_accepted`; declining still notifies no one. A successful password change
  notifies the user with `password_changed`, which says the other sessions were signed out.
  Migration `0007` allows both kinds. The dashboard lists and toasts both, and refreshes its
  friends and Borrow lists on an accepted request. The OpenCode plugin toasts
  `friend_request_accepted`.
- **Server, Dashboard, OpenCode plugin:** a lender can mark a provider as a subscription
  plan (`subscription` on providers; migration `0008`). Usage on it is priced and becomes debt
  as usual, and each usage event records `subscription_equivalent` as it was when the request
  was admitted, so changing the flag never relabels past usage. The dashboard's Lend form and
  the plugin's `/lend` show the flag; expense rows on a subscription plan say the cost is
  API-equivalent value, not spend.
- **Dashboard:** Borrow's usable providers have a Use button listing each model's id as
  OpenCode sees it, with a copy button and a link to Connect OpenCode. Group rows on Borrow
  list the group's members.
- **Dashboard:** expense, usage and settlement rows name their group. A group's page shows
  the group balance and the providers shared in the group. Splitwise's balances are split
  into Friends and Groups.

- **Server, Deploy:** `TS_TRUSTED_PROXIES` lists the IPs or CIDRs of reverse proxies whose
  `X-Forwarded-For` the server believes. The per-IP limits on register, login and password
  change, and the per-address cap on open `/api/events` streams, then key on the rightmost
  hop not in the list. From any other address, or when a hop does not parse, the header is
  ignored and the connection's address is used, as before. Empty by default; an entry that
  is not an IP or CIDR, or a `/0` range such as `0.0.0.0/0` or `::/0` that would let any
  client forge the header, stops the server at startup. `deploy/README.md` says which
  address to set under Compose.
- **Server:** when `TS_PUBLIC_URL` is `http://` on a host other than `localhost` or a
  loopback IP, the server logs a startup warning that browsers drop the `Secure` session
  cookie there, so nobody can sign in.
- **Deploy:** `deploy/release-check.sh` adds a `db-private` gate, which checks with `jq`
  that `db` publishes no port and joins only internal networks, with and without
  `deploy/compose.tls.yaml`, and a `backup-restore` gate, which registers a user, dumps,
  deletes the volume, restores and signs that user in. The script now needs `jq`.
- **Deploy:** `deploy/release-check.sh` adds four gates: `compose-services` (Compose
  deploys only `db` and `server`), `dashboard` (the server serves the compiled dashboard),
  `tls` (HTTPS through `deploy/compose.tls.yaml`), and `pinned-images` (every base image and
  every `postgres:` image reference in release-check, CI, `tests/scripts/e2e-env.sh` and
  `docs/install.md` is pinned by digest; a missing file fails the gate too).
- **Dashboard, OpenCode plugin:** an ask-first share the borrower must request reads "On
  request" on Borrow and the group page, and "on request" in `/borrow`. A scheduled share
  in `/borrow` says when it starts instead of offering to ask. Asking from a share that is
  ask-first or paused starts from that share's models, period and USD limit.
- **OpenCode plugin:** when OpenCode falls back from a configured Token Splitwise model that
  is not available yet, a toast says so once per session, naming the model and its lender
  and how to switch back in `/models`. It cannot stop that first request.
- **Tests and CI:** CI checks that the SDK's generated types match `contracts/openapi.yaml`
  (`check:generated`) and validates `deploy/compose.tls.yaml` with `docker compose config`.
- **Server, Dashboard, OpenCode plugin:** a balance left after an unfriend, a group leave or
  a removal can still be settled: a payment may go to anyone you have a non-zero balance
  with in that scope. A pair with nothing left to settle there is still refused.
- **Server, notifications:** a member an owner or admin removes from a group gets one
  `share_changed` "Removed from group" notice for each of the group's shares they could
  use. The dashboard refreshes its group lists on any `share_changed`, and Borrow's group
  filter falls back to all friends and groups when its group is gone.
- **Deploy:** `deploy/README.md` has the steps to upgrade from v0.1.3 and links here for
  what changed.
- **Dashboard:** a theme menu in every page's header picks Light, Dark or System, and a
  theme: Mono, the default, or one of OpenCode's 36 GUI themes, such as Catppuccin, Nord,
  Dracula and Tokyonight, each in light and dark. OpenCode's own default theme comes first,
  as "OpenCode", then Mono, then the rest by name. The choice is kept in the browser.
- **Docs:** `THIRD_PARTY_NOTICES.md` carries OpenCode's MIT licence, which covers the themes
  derived from it, and the Catppuccin, Nord and Dracula licences.
- **Server:** `GET` and `PUT /api/me/preferences` store a user's display `theme` and `mode`.
  Both are null until the first save, and `PUT` replaces both, either of which may be null.
  `theme` is any id of 1 to 32 lowercase letters, digits or hyphens, not checked against a
  list; `mode` is `light` or `dark`. With the session cookie a `PUT` needs an allowed
  `Origin`, as other cookie writes do; a bearer token needs none. Migration `0009` adds the
  table; a user's row is deleted with the user.
- **OpenCode plugin:** at startup the plugin checks `TOKEN_SPLITWISE_API_KEY` with the
  server and shows a warning toast when the server refuses it or cannot be reached, naming
  the variable and the server but never the key. Before, borrowed models were just missing.
  With a session token but no API key, an info toast says to set `TOKEN_SPLITWISE_API_KEY`
  to use models shared with you.
- **Tests and CI:** CI can be started by hand on any branch with
  `gh workflow run CI --ref <branch>`, and the `docker` job lints `deploy/*.sh` and
  `tests/scripts/*.sh` with shellcheck, pinned by digest.

### Changed

- **Deploy:** `deploy/release-check.sh`'s `pinned-images` gate also fails on an unpinned
  gitleaks or shellcheck image, and unless the Dockerfile's Bun tag, CI's `bun-version` and
  `package.json`'s `packageManager` name the same version. The `dashboard` gate no longer
  re-checks the API 404 body, which the black-box suite covers.
- **Docs:** `docs/releasing.md` tags a release only after CI passes, on the exact commit CI
  checked, and holds the one list of release-check gates and prerequisites. A release is now
  a merge of `main` into `stable`, which holds every release tag, instead of a
  `release/vX.Y` branch, and a hotfix branches from the released tag. There is one
  environment table, in `docs/install.md`, and the README says `.env` is read only by
  Docker Compose.
- **Docs:** the README is a short guide to running the server, using the dashboard and
  connecting OpenCode, with links to the deployment, install, architecture and release docs.
- **Contract:** `contracts/openapi.yaml` states more of what the server already does, and
  black-box tests pin each: `/v1/models` lists a share only while it is active and needs no
  approval; `visible_group_ids` naming a group you are not in is 400 `validation_failed`;
  `pending_request_id` names your newest open request on the provider; `/usage` `since` is
  inclusive and `until` exclusive and must be after `since`; `unread=false` lists every
  notification; own-resource use matches every `role`; share notices go to the share's user
  or the group's members other than the lender; removing someone else from a group needs the
  owner, or an admin removing a plain member (403 `forbidden`); and a failed password change
  counts against the login rate limit.
- **Dashboard:** toasts show top-center below the header, so they no longer cover the last
  table row's actions.
- **Contract:** `contracts/openapi.yaml` states who may act and the code otherwise: only a
  provider's owner may share it (404 `not_found` otherwise), only the owner may counter a
  share request (409 `conflict` for the requester, 404 for anyone else), only the recipient
  may answer a friend request (404), a plain group member adding someone is 403 `forbidden`,
  accepting out of turn is 409 `conflict`, editing a revoked or expired share is 409
  `conflict`, and a group share of a group you left or were removed from is 404 `not_found`
  on `/v1`. Black-box tests pin each, with unfriending, the per-user in-flight cap across
  keys and settlement scope.
- **CI:** the black-box job runs as three shards (`black-box-shard (1)` to `(3)`) behind one
  `black-box` check that fails unless all pass. The `docker` job lints the workflows with
  actionlint, pinned by digest and covered by `pinned-images`, and the `go` job's Postgres
  service health check connects over TCP. Two workflow steps no longer let `export` hide a
  failed command. Each shard runs two gate runs at once, about halving the job;
  `deploy/release-check.sh` still runs one at a time. CI runs on pushes and pull requests to
  `main` and `stable` instead of `main` and `release/**`.
- **Tests:** `tests/scripts/gate.sh` builds the server once per run instead of once per
  test file, and `GATE_SHARD=i/N` runs every Nth file of the same sorted list (`--list`
  prints it), for splitting the black-box suite across CI jobs. `GATE_JOBS` sets how many
  runs go at once, 2 by default, and shorter waits make the suites faster.
- **Server, notifications:** "New share" says when a scheduled share starts
  (`…, starting YYYY-MM-DD HH:MM UTC.`), or, for a share that needs approval, to ask for
  access with `/borrow` or on the Borrow page; the approval wording wins when both apply. A
  new `share_changed` "Share started" tells the grantees once when a scheduled share becomes
  active, by the sweep, an admitted request or a terms change. "Share updated" says when a
  lender switches a share to approve each request. The `share_request` notice names the
  requester and the provider.
- **Server, proxy:** `/v1`'s 403 `share_scheduled` gives the start time, and 403
  `share_requires_approval` says to ask with `/borrow` in OpenCode or on the dashboard's
  Borrow page.
- **Server:** `GET /borrow?group_id=` for a group you are not in is 404 `not_found` instead of
  an empty list, and `POST /share-requests` with a `group_id` the provider is not visible
  through is 404 `not_found` instead of being accepted. `via` in `/borrow` names what makes
  the provider visible: the filtered group, a group share's group, your friendship with the
  owner only when a direct share or `friends` visibility applies, or else a visible group.
- **Contract:** `contracts/openapi.yaml` now states behaviour it left open: who each
  visibility reaches, `visible_group_ids` rules, `Borrowable.share` and `requests_used`, that
  a request's own `max_tokens` and `max_completion_tokens` are replaced by its output cap,
  that accepting a request creates a new auto share starting at acceptance if no start was
  set, that `Idempotency-Key` replays only a 2xx, that lists are ordered by when rows were
  recorded, that a group owner cannot leave (409), that paying a group member who is not a
  friend needs `group_id` (404 otherwise), what `unresolved_count` counts, and that names
  must not be blank.
- **Dashboard:** Borrow drops a group filter the server says you left instead of showing an
  error.
- **Deploy, CI:** the image build installs packages before copying source, with a cache
  mount, so a source-only change reuses the install step; the image's contents are
  unchanged. The database healthcheck polls every second while it starts. CI caches bun's
  package cache and gives the `go` and `black-box` jobs separate Go caches.
- **Server, security:** the session cookie is now `__Host-ts_session` (Secure, `Path=/`, no
  `Domain`), so a sibling subdomain cannot plant a session cookie the server would read
  first. A `ts_session` cookie is no longer a credential: everyone signed in to the dashboard
  signs in once more after upgrading. Plugin and CLI bearer tokens are unaffected. The old
  `ts_session` cookie is left in the browser, not cleared.
- **Deploy:** `.env.example` leaves `TS_ALLOWED_ORIGINS` empty instead of allowing the Vite
  dev server, `http://localhost:5173`, and drops the `VITE_API_BASE_URL` block, which
  nothing read: Vite loads `.env` only from `src/dashboard`, and the dashboard calls `/api`
  on its own origin.
- **Deploy:** the `db` container's log is capped like the server's, at five 10 MB
  `json-file` files.
- **Tests and CI:** CI fails when `go test` skips a test, as `deploy/release-check.sh`
  already did, so losing `TS_TEST_DATABASE_URL` can no longer pass the database tests by
  skipping them.
- **Server, notifications:** limit and expiry notices name the provider and the other
  person, such as "Bob's share of your Mock OpenAI reached its USD limit.", and every share
  notice on a group share ends with the group's name. The user whose action caused a share
  notice is never sent it. When a borrower ends a friendship, the lender is told their share
  ended.
- **OpenCode plugin:** notification text runs to 300 characters, so the longest notice is
  shown whole, and a burst of notices with one title shows the first one's text with
  "(+N more)". `/borrow` picks terms the way `/lend` does: a provider with no shareable
  models says so, model ids the contract cannot accept are left out, and there is no "All
  models" choice above 100 models.
- **Dashboard:** form dialogs and inline forms load only when opened or shown, so Borrow,
  Lend, Splitwise and Settings each load about 40 kB (gzip) less on first visit.
- **Server, proxy:** `/v1` error messages, including those in stream error events and the
  401 for a missing or invalid API key, 429 `rate_limited` and 500 `internal`, are plain
  sentences that say what to do next. The 429 `rate_limited` says the limit is for the whole
  account, since all of a user's API keys share it. A revoked, expired or used-up share, a
  model with no known price, and a stream stopped for one of these name one next step: pick
  another model, ask again with `/borrow`, or ask the lender. The invalid-key 401 says to set
  the new key and restart the client, and `upstream_error` no longer says to try again.
  Error codes, statuses and headers are unchanged, and the management API keeps its wording.
- **Server:** a provider `base_url` the server refuses gives the reason alone, without an
  `invalid base_url:` prefix, and a private, local or unresolvable host reads "Use a public
  https:// address; local or private network addresses can't be used." The two
  `Idempotency-Key` 409s for an attempt still in progress say to wait a few seconds and check
  before trying again, since the earlier attempt may still succeed.
- **Server, auth:** when the server is already hashing as many passwords as it allows,
  register, login and password change answer 503 `server_busy` with `Retry-After`, instead
  of 429 `rate_limited`. Waiting behind another request from the same address is still 429.
  The dashboard says "The server is busy. Try again in a few seconds."
- **Server, Dashboard, Docs:** sessions last 60 days instead of 14, and are still not
  extended on use. Connect OpenCode and `docs/install.md` say so.
- **Dashboard:** Mono (black and white) is the default theme instead of Catppuccin Latte and
  Mocha, which stay in the theme menu as Catppuccin.
- **Server, notifications:** `/api/events` delivers each notification at least once: one can
  arrive up to 10 seconds out of id order, and after a reconnect one already received can
  arrive again. Clients deduplicate by notification id, as the dashboard and the OpenCode
  plugin now do.
- **Server:** `TS_UPSTREAM_ALLOW_INSECURE_HOSTS` entries the upstream guard cannot parse
  (such as `ab-:8080`, `999:8080` or `127.1:8080`) now stop the server at startup instead of
  being silently ignored, and entries the guard accepts but config used to refuse (such as
  `mock.:8080`) are now accepted. The startup warning lists entries in the guard's form.
- **Server:** dashboard assets of 1 KiB or more are sent gzip-compressed to clients that
  accept it, with `Vary: Accept-Encoding`; the dashboard's entry script goes from about
  380 kB to about 125 kB over the wire. API, event-stream and `/v1` responses are never
  compressed.
- **Dashboard:** a rate-limited form says how long to wait, such as "Too many requests. Try
  again in 1 minute.", instead of the server's raw message.
- **Server, notifications:** share, share-request and provider-delete notifications name
  who acted and the provider, such as "Alice revoked your share of Mock OpenAI.", and quote
  group names exactly as written.
- **OpenCode plugin:** `/models` names a model before its owner and provider, such as
  "gpt-4o · Alice's Mock OpenAI", and `/borrow`, `/lend` and `/splitwise` rows put the
  amount, state or provider before people's names, so OpenCode's row width cuts names rather
  than facts.

### Removed

- **OpenCode plugin:** the `dashboardUrl` option, which was parsed but never used. Setting it
  is now refused as an unknown option.
- **SDK:** `addMoney` and `compareMoney`, and the type exports `paths`, `ClientAuth`,
  `ClientOptions`, `Event` and `FormatUsdOptions`, are no longer exported.

### Fixed

- **Dashboard:** Activity reads "Ana used your provider" instead of "Ana used You's provider".
- **OpenCode plugin:** the toast after sharing with a group from `/lend` starts "Group …".
- **Docs:** the README's setup makes `.env` readable only by its owner.
- **Server:** a provider's `display_name` or a model id that is only whitespace is 400
  `validation_failed`, like other names. Before, it was stored and showed blank in `/borrow`
  and notices.
- **Dashboard:** Settle up can pay a group member who is not your friend: choose the group
  first and "Paid to" lists its members; with no group it lists friends. A former friend you
  still owe is shown by name instead of a blank field, changing the group clears a payee
  outside it, and a payee you may not pay in that scope gets a plain message instead of "not
  found". Group balance rows you owe on get a Settle up button. A former friend's balance
  row reads "Former friend", and a share change refreshes the friends list.
- **Dashboard:** unpriced usage reads "couldn't be priced, so these balances leave it out"
  and "No official price", since such events are never repriced.
- **Deploy:** the database healthcheck connects over TCP. Postgres's first-start setup
  server listens only on its socket, so the old check could pass before the real server
  was up, and the server could start against a database about to restart.
- **Dashboard:** the model-choice error is tied to each model checkbox and focuses the
  first; opening the mobile menu focuses the current page's link, and one Escape closes it;
  a wrong sign-in password marks both fields invalid; a wrong current password reads "Your
  current password is incorrect."
- **Server, notifications:** a member removed from a group now gets a "Removed from group"
  `share_changed` notice for each of that group's shares they lent, so their Lend page
  refreshes. Before, only the remaining members were told.
- **Server, notifications:** "New share" names the lender and provider:
  `<lender> shared <provider> with you.`, plus the group suffix for a group share.
- **Server, proxy:** a stored credential the server's key cannot decrypt, for example after a
  restore under another `TS_CREDENTIAL_ENCRYPTION_KEY`, gets 502 `credential_unavailable`
  instead of 500. Nothing is sent upstream, no usage is recorded and the reservation is
  released. The server checks every stored credential at startup and logs one error with the
  count; such providers report `credential_set` false until the credential is re-entered.
- **Server, proxy:** a stream stopped because its share was revoked, its provider deleted,
  the share expired or its USD limit ran out now ends with `share_revoked`, `share_expired` or
  `limit_exhausted`, as the contract says, instead of `request_cancelled`. The event's error
  type is `permission_denied` for the first two and `insufficient_quota` for
  `limit_exhausted`, so OpenAI-compatible clients such as OpenCode do not retry it. A USD
  limit stops a started stream once the share's recorded spend reaches it: priced usage,
  plus the whole reservation of any request that ended without final usage. That happens at
  once when another request on the share settles, otherwise within about a second. A
  request limit never stops a started stream.
- **Server, proxy:** a member removed from a group, or leaving it, now has in-flight requests
  on the group's shares cancelled. A stream ends with a `share_revoked` event; a
  non-streaming request gets 403 `share_revoked`. Other members' requests continue.
- **Server, proxy:** a non-streaming request the server stops because its share was revoked
  or expired or its limit ran out gets 403 `share_revoked` or `share_expired`, or 402
  `limit_exhausted`, with `x-should-retry: false`, instead of a retryable 502
  `upstream_error`.
- **Server, accounting:** a friend's `net` in the friends list counts only direct balances,
  as `/balances` does; it used to add group debts too.
- **Server, accounting:** a usage record whose write fails is retried up to 3 times before it
  is logged and dropped. A retry after a write that succeeded no longer releases the
  reservation a second time, which could free another request's reservation and let a
  share spend past its limit.
- **Deploy:** `deploy/compose.yaml` passes `TS_UPSTREAM_HEADER_TIMEOUT`,
  `TS_UPSTREAM_IDLE_TIMEOUT` and `TS_UPSTREAM_MAX_DURATION` to the server. Before, Compose
  dropped them and the server always used `300s`, `120s` and `60m`. A value that is not a
  positive Go duration with a unit, such as `60`, now stops the server at startup.
- **Dashboard:** the Use dialog's Connect OpenCode link is underlined and readable (6.57:1
  in light mode, was 4.45:1).
- **OpenCode plugin:** the `/lend` menu counts exhausted shares by name: "N active, paused,
  scheduled or exhausted".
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
  that one. Before, it was stored and listed but its live event never came. A resume with
  `Last-Event-ID` now replays from 10 seconds before that id, the id itself included, so
  such a notification is not lost across a reconnect either. Before, only later ids were
  replayed.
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
  reconnect, is toasted once. That now holds after OpenCode restarts, and for notifications
  already counted in the start-up summary of unread ones: the plugin saves the latest 100
  notification ids with its place in the stream.
- **Server, notifications:** logging out, logging out everywhere, changing the password, and
  a sign-in that evicts the oldest session now end the revoked sessions' open `/api/events`
  streams at once. Before, such a stream kept receiving notifications for up to a minute.
- **Server, notifications:** one client address may hold at most 50 open `/api/events`
  streams; one more gets the same 429 as the server-wide cap.
- **OpenCode plugin:** in `/splitwise` expenses, the subscription marker comes first and
  reads "API-equivalent, not spend", so a long name can no longer push it off the row.
- **Server, notifications:** `/api/events` sends an SSE comment as soon as a stream opens.
  Before, it sent nothing until the first notification or heartbeat, 25 seconds in, so a
  client that waits for the first byte did not see the stream open until then.
- **Server, Dashboard, OpenCode plugin:** a 409 `conflict` on providers, shares, share
  requests, friends, groups, sign-up or settlements now says why, for example `The requested
  end date has already passed.`, `You already answered this friend request.` or `You already
  confirmed this payment.` Before, most said `this conflicts with the current state`, and a
  settlement `the settlement is no longer pending`. Status and code are unchanged. The
  dashboard shows the reason in its dialogs and error toasts; sign-up, sending a friend
  request and adding a group member keep their own message on the field. The OpenCode plugin
  shows the reason for every 409, where it used to say `That changed in the meantime. Run
  the command again.`
- **OpenCode plugin:** a request the server rejects with 400 `validation_failed` names each
  rejected field and why, for example `group_id required unless you are friends with the
  provider's owner`, instead of `request validation failed`.
- **OpenCode plugin:** a refused settle-up in `/splitwise` says you can no longer pay that
  person because you are not friends and your balance with them is settled. Before, it said
  the item does not exist or is not visible to you, for a person the list had just shown.
- **OpenCode plugin:** notification toasts show bodies of up to 320 characters whole, so the
  longest share notices are not cut.
- **OpenCode plugin:** `/borrow` on a request the owner countered says they proposed
  different terms, to accept or decline in the dashboard. Before, it said you had already
  asked and would be notified of their decision.
- **SDK:** the `/api/events` reader waits at most 5 minutes when the stream answers 429 with
  a longer `Retry-After`. Before, a `Retry-After` of a day paused OpenCode's notifications
  for a day.
- **SDK:** the `/api/events` reader handles a long event line that arrives in many small
  pieces in linear time. Before, each piece rescanned the whole line so far, so a broken or
  hostile server could tie up OpenCode's CPU on every reconnect.
- **Dashboard:** when the browser gives up on the event stream and the dashboard opens a new
  one, it resumes from the last notification received, so notifications that arrived in the
  gap are toasted; repeats from the replay are dropped by id. Before, the new stream started
  live: those notifications were never toasted, though the refetch on reopen still listed
  them, so none were lost or shown twice. A stream that had received none still starts live.
- **Server, proxy:** a USD-limited share with money left, but less than a request could
  cost, refuses it with "This share has less left than this request could cost; ask the
  lender to raise the limit, or set a lower max_tokens." Before, it said "This share's limit
  is used up." while `/borrow` still showed money left. It is still 402 `limit_exhausted`
  with the same headers.
- **Dashboard:** errors say what happened in plain words: "Can't reach the server. Check
  your connection and try again." when no answer came, "The server hit a problem. Try again
  in a moment." for a server error, and what to do about something that no longer exists,
  instead of "Failed to fetch", the server's raw text or "not found". Sign-out and the
  session error screen mention the connection only when that is the cause, and an expired
  session during an action gets one toast.
- **Dashboard:** offline, an action fails at once with "Can't reach the server" instead of
  spinning forever, and a failed action shows its error without first waiting for the
  lists to refresh, which took about 3 seconds offline.
- **Dashboard:** sign-in and sign-up from an address the server does not allow say to open
  Token Splitwise at its configured address. Asking for a share that is gone names its owner
  and provider. Removing a friend, API key, provider or group member that is already gone,
  or leaving a group you are no longer in, counts as done. Adding a member who unfriended
  you, or sending a friend request to your own handle, says why on the field. A deleted
  group's page drops a Try again that cannot work. Field errors read "USD limit", "Base
  URL", "Group" and "Friend or group" instead of the server's field names.
- **Dashboard:** after three refused event streams in a row while the server still answers,
  for example with too many tabs open, a toast says "Live updates are paused. Close other
  Token Splitwise tabs or reload this one." Before, the tab kept reconnecting and silently
  got no live updates.
- **Dashboard:** on a plain-http address other than `localhost` or a loopback IP, where the
  browser drops the session cookie, sign-in and sign-up say "This address isn't secure
  (plain http), so your browser can't keep you signed in. Open Token Splitwise over https."
  Before, signing in seemed to work and then said the session had expired. A new account's
  toast there adds "Sign in over https to use it." When the server refuses the address
  itself, only that error shows.
- **Dashboard:** a table too wide for the screen, such as on a phone, shows a fade at its
  edge and "Scroll for more" until scrolled to the end, and can be scrolled from the
  keyboard. A table that fits is unchanged.

### Security

- **Deploy:** the Dockerfile's `# syntax=` frontend and base images, `postgres:18-alpine` in
  `deploy/compose.yaml`, `deploy/release-check.sh`, CI and `tests/scripts/e2e-env.sh` are
  pinned by digest, so `pull` and `build --pull` fetch only what the checkout pins, and a
  retagged image cannot change a build. A newer image arrives with a commit that bumps the
  pin; `deploy/README.md` lists where.
- **Server:** the server sends HSTS when `TS_PUBLIC_URL` is `https://`, not only when it
  serves TLS itself, so a deployment behind a TLS-terminating proxy gets it too.
- **Deploy:** `.env.example` leaves `POSTGRES_PASSWORD`, `TS_DATABASE_URL` and
  `TS_CREDENTIAL_ENCRYPTION_KEY` empty, so Compose refuses to start until they are set.
  Before, a copied template initialised the database volume with the password `CHANGE_ME`.
- **Server:** a user may have at most 4 requests waiting on an `Idempotency-Key` whose first
  request is still running; one more gets 409 `conflict` at once, saying to wait and check.
  Before, any number could wait, each polling the database, so one user could tie up the
  server's database connections.
- **Deploy:** the Docker build context leaves out `.env` files, `*.key` and `*.pem` files,
  `secrets/` and `node_modules` at any depth, not only at the repository root. Before, a
  `src/dashboard/.env` or a `src/server/*.key` was copied into a build stage and its cache;
  the final image never held them.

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
