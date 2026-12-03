# Local development

For running the stack with Docker Compose, see [deploy/README.md](../deploy/README.md).

## Prerequisites

| Tool | Version | Source of the version |
|---|---|---|
| Go | 1.27 | `go 1.27` in `src/server/go.mod`; CI reads the same file |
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
  -e POSTGRES_PASSWORD="$pw" postgres:18-alpine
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

## Environment variables

Names and safe placeholders are in `.env.example`. Copy it to `.env` (git-ignored) only for
Docker Compose. In the Required column, "yes" means the server refuses to start without the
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
| `TS_UPSTREAM_MAX_DURATION` | no, default `60m` | server | Go duration after which one proxied request is ended, even if the upstream keeps sending |
| `TS_UPSTREAM_ALLOW_INSECURE_HOSTS` | no, tests only | server | Exact `host:port` list that may be reached over plain HTTP on a private address, for a local mock upstream. Never set in a shared deployment. |
| `TS_CREDENTIAL_ENCRYPTION_KEY` | yes | server | Base64 of 32 bytes; encrypts stored upstream credentials, so losing it loses them |
| `TS_LOG_LEVEL` | no, default `info` | server | `debug`, `info`, `warn` or `error` |
| `TS_PERSIST_REQUEST_BODIES` | no, default `false` | server | Body persistence is not implemented; the server refuses to start with `true` |
| `VITE_API_BASE_URL` | no | dashboard build | Management API base URL, compiled into the dashboard; unset, it is same-origin `/api` |
| `TS_TEST_DATABASE_URL` | tests only | Go tests | PostgreSQL server for integration tests (above) |

Every `VITE_*` variable is compiled into the browser bundle and is therefore public. Never
put a provider key, signing key, admin token or any other secret behind that prefix.
