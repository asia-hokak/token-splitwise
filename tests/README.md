# Tests

## Running

- Offline: `bun test ./tests/`. Files that need a server skip themselves when
  `TS_E2E_BASE_URL` is unset.
- One file against a fresh server and Postgres:
  `tests/scripts/e2e-env.sh <server-worktree> -- bun test ./tests/<dir>/<file>.test.ts`.
- Full release gate: `tests/scripts/gate.sh <server-worktree>`. It runs every file on its
  own, with a fresh server for each live one, because every test registers fresh users
  from 127.0.0.1: the server allows 100 registrations per hour per IP, and the login
  limiter (keyed by handle and IP) allows a burst of 10 and then one per 90 s.
  `tests/e2e/credential-key.test.ts` runs in its own new-key mode: the server is restarted
  on the same database with a new credential key between a before and an after run.
- `TS_E2E_SERVER_BIN=<absolute path>` makes `e2e-env.sh` run that server binary instead of
  building one; `gate.sh` builds the server once and sets it for every run but dns-stub.
- `GATE_SHARD=i/N tests/scripts/gate.sh <server-worktree>` runs only the i-th of every N test
  files with all their modes; `GATE_SHARD=i/N tests/scripts/gate.sh --list` prints them.

In a git worktree, run `bun install --frozen-lockfile` there first. Without its own
`node_modules`, Bun resolves `@token-splitwise/sdk` to the main checkout's `src/sdk`, so both
scripts refuse to start, and `tests/guards/local-packages.test.ts` fails.

Both scripts describe their modes, knobs and exit codes under `--help`. `GOCACHE` and
`GOMODCACHE` default to `tmp/cache/go-build` and `tmp/cache/go-mod` under the repo root when
unset; logs go to `tmp/logs/`.

## Rules the suites follow

The suites are black-box: they talk to the server over HTTP and assert against
`contracts/openapi.yaml`. Every request that reaches an upstream goes through an
`openai_compatible` provider pointed at the mock upstream in `tests/mocks/upstream.ts`. The
`openai` and `anthropic` kinds ignore `base_url` and would reach the real providers, so the
security suites create `openai` providers only with synthetic credentials, for management-API
checks, and never send them chat requests. `tests/guards/no-real-upstream.test.ts` fails if
a file, or a helper it imports, does both.

## Not covered black-box

- The 50-session cap per user. Reaching it takes 51 logins, which the login limiter spreads
  over more than an hour. The backend's Go tests (`src/server/internal/auth`) cover it.
- The 512 total in-flight cap, which is too heavy for one machine. The 16-per-user cap is
  tested in `tests/performance/limits.test.ts`.
- The `openai` and `anthropic` provider kinds, which have no overridable `base_url`. The
  proxy's Go tests (`src/server/internal/proxy`) cover them against an `httptest` upstream.
- The `current_password` minLength on changePassword, which no response can be attributed
  to. It is on the skip list in `tests/e2e/contract-bounds.test.ts`.
- The TLS 1.2 minimum of the server's own TLS listener. Go's TLS server refuses older
  versions by default, so no black-box test could tell the setting is missing.
  `tests/security/tls.test.ts` covers the rest of that listener in gate mode tls.
