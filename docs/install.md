# Local development

For running the stack with Docker Compose, see [deploy/README.md](../deploy/README.md).

## Prerequisites

| Tool | Version | Source of the version |
|---|---|---|
| Go | 1.27 | `go 1.27` in `src/server/go.mod`; CI and the image build with the exact version pinned in `deploy/Dockerfile` |
| Bun | 1.4.5 (at least 1.4.0) | CI pins 1.4.5; `engines.bun` in `package.json` |
| Docker | with Compose v2 | only for PostgreSQL and the deployment |

`curl` and `openssl` are used below. `go test -race` needs a C compiler (cgo).

## TypeScript workspaces

From the repository root:

```sh
bun install
bun run lint
bun run format:check
bun run typecheck
bun run test
bun run build
```

The workspaces are `src/dashboard`, `src/opencode-plugin` and `src/sdk`. Each root script runs
the script of the same name in every workspace that defines it; `build` writes
`src/dashboard/dist/`. Use `bun run test`, not a bare `bun test`: the dashboard's DOM preload
applies only through its own script.

## Go server

All Go commands run from `src/server/`:

```sh
cd src/server
go build ./...
go vet ./...
gofmt -l .
go test ./...
go test -race ./...
```

`gofmt -l` prints nothing when every file is formatted. Without a database the PostgreSQL
tests are skipped; `go test -v` shows them as `SKIP` (see below).

## Throwaway PostgreSQL for tests

Tests that need PostgreSQL connect to the server named by `TS_TEST_DATABASE_URL`, create
a database for each test and drop it afterwards, so the role needs `CREATEDB`. The image's
`postgres` superuser has it. The password is generated in the shell and never written to
the repository.

```sh
pw="$(openssl rand -hex 16)"
docker run -d --rm --name ts-dev-pg -p 127.0.0.1:55432:5432 \
  -e POSTGRES_PASSWORD="$pw" \
  postgres:18-alpine@sha256:0115267ab5a509022df9319c77be365cef335adb71556c75f60f5360ee247e71
until docker exec ts-dev-pg pg_isready -h 127.0.0.1 -U postgres; do sleep 1; done
export TS_TEST_DATABASE_URL="postgres://postgres:${pw}@127.0.0.1:55432/postgres?sslmode=disable"
go test ./...
```

The port is bound to loopback only.

## Running the server

The server needs PostgreSQL. With the container above still running, still in `src/server/`:

```sh
docker exec ts-dev-pg psql -U postgres -qc 'CREATE DATABASE ts'
export TS_PUBLIC_URL=http://127.0.0.1:8080
export TS_DATABASE_URL="postgres://postgres:${pw}@127.0.0.1:55432/ts?sslmode=disable"
export TS_CREDENTIAL_ENCRYPTION_KEY="$(openssl rand -base64 32)"
go run ./cmd/server
```

From a second terminal:

```sh
curl -fsS http://127.0.0.1:8080/healthz
```

The probe prints `{"status":"ok"}`. On startup the server applies migrations and loads the
built-in rate cards. A missing or invalid variable stops it with one line per variable.
Ctrl-C shuts it down cleanly. Set `TS_HTTP_ADDR=127.0.0.1:18080` to listen elsewhere, and
`TS_DASHBOARD_DIR=../dashboard/dist` after `bun run build` to serve the dashboard too. The
server reads only the process environment and does not load `.env` itself.

Remove the container when done; `--rm` also deletes its data volume:

```sh
docker stop ts-dev-pg
unset pw TS_TEST_DATABASE_URL TS_PUBLIC_URL TS_DATABASE_URL TS_CREDENTIAL_ENCRYPTION_KEY
```

## OpenCode plugin

The plugin is written against OpenCode 2.4.1 and is not published. After `bun install`, list
its directory under `plugins` in `opencode.json`:

```json
{ "plugins": ["file:///absolute/path/to/token-splitwise/src/opencode-plugin"] }
```

It reads its settings when OpenCode starts, so restart OpenCode after changing one.

| Variable | Needed for | Value |
|---|---|---|
| `TOKEN_SPLITWISE_URL` | everything | The server's origin, as in `TS_PUBLIC_URL`: https, or http on `localhost`, `127.x.x.x` or `[::1]`; no path, query, fragment or credentials |
| `TOKEN_SPLITWISE_API_KEY` | the provider | A `tsk_…` proxy key from the dashboard's Settings → API keys |
| `TOKEN_SPLITWISE_SESSION_TOKEN` | commands and notifications | A session token from the dashboard's Settings → API keys → Connect OpenCode, or the `token` that `POST /api/auth/login` returns for `handle`, `password` and `"session_mode": "bearer"`; it lasts 14 days |

A user keeps at most 50 sessions; a sign-in beyond that ends the oldest, which can sign the
plugin out. Then get a new token and restart OpenCode.

The option `serverUrl`, in the entry's object form
`{ "package": "file:///…", "options": { "serverUrl": "https://…" } }`, sets the origin when
`TOKEN_SPLITWISE_URL` is unset. Secrets are read only from the environment: an unknown
option, a secret included, leaves the plugin unconfigured.

The provider `token-splitwise` offers the models `GET /v1/models` returns, a borrowed one as
`token-splitwise/<share_id>/<model>`, and rechecks the list every 30 seconds. Without the API
key or with an invalid setting it is not added, and a `[token-splitwise]` warning says why.

| Command | Does |
|---|---|
| `/borrow` | Lists providers shared with you. A ready one names its models as `/models` shows them; for another, asks the owner for models, 1, 7 or 30 days and an optional USD limit |
| `/lend` | Shares a provider with a friend or group, pauses, resumes or revokes a share, and accepts, declines or counters a request. Providers are registered on the dashboard |
| `/splitwise` | Shows balances and recent expenses, records a payment to a friend, and confirms or rejects one to you |

A command that fails shows one error toast saying why. Notifications arrive as toasts, several
within half a second as one. The first start toasts the number of unread ones; later starts
toast those that arrived while OpenCode was closed. Nothing is marked read. A dropped stream
reconnects; an expired session token stops notifications with one warning toast until
OpenCode restarts.

## Changes since 0.1.3

- The dashboard's session cookie is now `__Host-ts_session`, and it is always `Secure`.
  Sign in again after updating; the old `ts_session` cookie is ignored. Browse on
  `localhost` or a loopback IP: with an `http://` `TS_PUBLIC_URL` on any other host the
  server logs a startup warning, and browsers drop the cookie.
- `.env.example` leaves `POSTGRES_PASSWORD`, `TS_DATABASE_URL` and
  `TS_CREDENTIAL_ENCRYPTION_KEY` empty, so Compose refuses to start until you fill them.
  The server reads only the process environment, as before.
- `TS_ALLOWED_ORIGINS` is empty in the template. To use the dashboard through the Vite dev
  server, set it to `http://localhost:5173`.
- The `VITE_API_BASE_URL` block is gone from `.env.example`. Vite reads `.env` only from
  `src/dashboard`, so the root value was never used. Unset, the dashboard calls `/api` on
  its own origin.
- `TS_TRUSTED_PROXIES` is new and empty by default; leave it empty in development.
  Compose now passes `TS_UPSTREAM_HEADER_TIMEOUT`, `TS_UPSTREAM_IDLE_TIMEOUT` and
  `TS_UPSTREAM_MAX_DURATION` to the server. Each must be a positive Go duration with a
  unit, such as `60m` (not `60`), or the server stops at startup.
- CI now fails on a skipped Go test, as `deploy/release-check.sh` already did, so run
  `go test` with `TS_TEST_DATABASE_URL` set. `deploy/release-check.sh` also needs `jq` now.

## Environment variables

Names and safe placeholders are in `.env.example`. Copy it to `.env` (git-ignored) only for
Docker Compose, then `chmod 600 .env`: it holds the database password and the credential
encryption key. In the Required column, "yes" means the server refuses to start without the
value, and so does `deploy/compose.yaml`; "Compose" means only `deploy/compose.yaml` does.

| Variable | Required | Read today | Purpose |
|---|---|---|---|
| `TS_HTTP_ADDR` | no, default `127.0.0.1:8080` | server | Listen address. Compose overrides it with `0.0.0.0:8080` inside the container. |
| `TS_PUBLIC_URL` | yes | server | Base URL the dashboard and plugin use to reach the server; its origin is always allowed |
| `TS_ALLOWED_ORIGINS` | no | server | More exact origins, comma-separated, for CORS and the cookie `Origin` check |
| `TS_DATABASE_URL` | yes | server | PostgreSQL connection string; host is `db` under Compose |
| `POSTGRES_USER`, `POSTGRES_PASSWORD`, `POSTGRES_DB` | Compose | `db` container | Role and database created when the Compose volume is first initialised |
| `TS_TLS_CERT_FILE`, `TS_TLS_KEY_FILE` | no, both or neither | server | Serve HTTPS from the server itself. Under Compose they are paths inside the container, such as `/run/tls/fullchain.pem` |
| `TS_TLS_DIR` | with `deploy/compose.tls.yaml` | Compose | Absolute host directory holding the certificate and key, mounted read-only at `/run/tls` |
| `TS_PUBLISH_ADDR` | no, default `127.0.0.1:8080` | Compose | Host address the server port is published on |
| `TS_DASHBOARD_DIR` | no | server | Directory of the compiled dashboard; the image sets `/app/dashboard`. Unset, no dashboard is served |
| `TS_UPSTREAM_HEADER_TIMEOUT` | no, default `300s` | server | Go duration within which an upstream must send response headers |
| `TS_UPSTREAM_IDLE_TIMEOUT` | no, default `120s` | server | Go duration after which a silent upstream response is cut off |
| `TS_UPSTREAM_MAX_DURATION` | no, default `60m` | server | Go duration that caps how long one proxied request may run, whatever the upstream sends |
| `TS_TRUSTED_PROXIES` | no, default empty | server | IPs or CIDRs, comma-separated, whose `X-Forwarded-For` is believed. Set it only when a reverse proxy fronts the server; see `deploy/README.md` |
| `TS_UPSTREAM_ALLOW_INSECURE_HOSTS` | no, tests only | server | Exact `host:port` list that may be reached over plain HTTP on a private address, for a local mock upstream. Never set in a shared deployment. |
| `TS_CREDENTIAL_ENCRYPTION_KEY` | yes | server | Base64 of 32 bytes; encrypts stored upstream credentials, so losing it loses them |
| `TS_LOG_LEVEL` | no, default `info` | server | `debug`, `info`, `warn` or `error` |
| `TS_PERSIST_REQUEST_BODIES` | no, default `false` | server | Body persistence is not implemented; the server refuses to start with `true` |
| `VITE_API_BASE_URL` | no | dashboard build | Management API base URL, compiled into the dashboard; unset, it is same-origin `/api` |
| `TS_TEST_DATABASE_URL` | tests only | Go tests | PostgreSQL server for integration tests (above) |

Every `VITE_*` variable is compiled into the browser bundle and is therefore public. Never
put a provider key, signing key, admin token or any other secret behind that prefix.
