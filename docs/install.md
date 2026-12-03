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
bun run typecheck
bun run test
bun run build
```

The workspaces are `src/dashboard`, `src/opencode-plugin` and `src/sdk`. Each root script runs
the script of the same name in every workspace that defines it: `lint` and `build` run only in
the dashboard (`build` writes `src/dashboard/dist/`), `typecheck` and `test` run in all three.
Use `bun run test`, not a bare `bun test`: the dashboard's DOM preload applies only through its
own script.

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

Run the server and probe it from a second terminal:

```sh
go run ./cmd/server
```

```sh
curl -fsS http://127.0.0.1:8080/healthz
```

The probe prints `{"status":"ok"}`. Ctrl-C shuts the server down cleanly. Set
`TS_HTTP_ADDR=127.0.0.1:18080` to listen elsewhere. The server reads only the process
environment and does not load `.env` itself.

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

The port is bound to loopback only. Remove it when done; `--rm` also deletes its data volume:

```sh
docker stop ts-dev-pg
unset pw TS_TEST_DATABASE_URL
```

## Environment variables

Names and safe placeholders are in `.env.example`. Copy it to `.env` (git-ignored) only for
Docker Compose. "Compose" in the Required column means `deploy/compose.yaml` refuses to start
without the value.

| Variable | Required | Read today | Purpose |
|---|---|---|---|
| `TS_HTTP_ADDR` | no, default `127.0.0.1:8080` | server | Listen address. Compose overrides it with `0.0.0.0:8080` inside the container. |
| `TS_PUBLIC_URL` | Compose | planned | Base URL the dashboard and plugin use to reach the server |
| `TS_ALLOWED_ORIGINS` | no | planned | Exact CORS origin allow-list, comma-separated |
| `TS_DATABASE_URL` | Compose | planned | PostgreSQL connection string; host is `db` under Compose |
| `POSTGRES_USER`, `POSTGRES_PASSWORD`, `POSTGRES_DB` | Compose | `db` container | Role and database created when the Compose volume is first initialised |
| `TS_TLS_CERT_FILE`, `TS_TLS_KEY_FILE` | no, both or neither | planned | Serve HTTPS from the server itself |
| `TS_PUBLISH_ADDR` | no, default `127.0.0.1:8080` | Compose | Host address the server port is published on |
| `TS_DASHBOARD_DIR` | no | planned | Directory of the compiled dashboard; the image sets `/app/dashboard` |
| `TS_UPSTREAM_ALLOW_INSECURE_HOSTS` | no, tests only | planned | Lets tests reach a local mock upstream over plain HTTP. Never set in a shared deployment. |
| `TS_CREDENTIAL_ENCRYPTION_KEY` | Compose | planned | Encrypts stored upstream credentials; losing it loses them |
| `TS_LOG_LEVEL` | no, default `info` | planned | `debug`, `info`, `warn` or `error` |
| `TS_PERSIST_REQUEST_BODIES` | no, default `false` | planned | Stores prompt and response bodies; local debugging only |
| `VITE_API_BASE_URL` | dashboard build | planned | Management API base URL, compiled into the dashboard |
| `TS_TEST_DATABASE_URL` | tests only | Go tests | PostgreSQL server for integration tests (above) |

Every `VITE_*` variable is compiled into the browser bundle and is therefore public. Never
put a provider key, signing key, admin token or any other secret behind that prefix.
