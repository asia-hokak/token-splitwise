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

The plugin is written against OpenCode 2.4.1 and is not published; `/lend` → **Share a
provider from OpenCode** needs OpenCode 2.4.4. After `bun install`, list its directory under
`plugins` in `opencode.json`:

```json
{ "plugins": ["file:///absolute/path/to/token-splitwise/src/opencode-plugin"] }
```

### Set it up

In the OpenCode TUI, run `/splitwise` and choose Settings:

1. **Server**: the server's origin, as in `TS_PUBLIC_URL`: https, or http on `localhost`,
   `127.x.x.x` or `[::1]`; no path, query, fragment or credentials.
2. **Session**: paste a session token from the dashboard's Settings → API keys → Connect
   OpenCode, or the `token` that `POST /api/auth/login` returns for `handle`, `password` and
   `"session_mode": "bearer"`. It lasts 60 days. The commands and notifications use it.
3. **API key**: paste a `tsk_…` proxy key from the dashboard's Settings → API keys, or, while a
   session token is set and no API key is, choose Create an API key for this computer. That key
   is saved without being shown. The provider uses the API key.

A pasted token or key is checked with the server before it is saved. If the server refuses it
(HTTP 401), nothing is saved. If the server can't be reached or answers another error, a "Not
checked" dialog gives the reason and asks "Save anyway?".

Changes apply without restarting OpenCode, and a toast says how: "Provider updated:" and the
model count; why the provider has no models; "Couldn't refresh the models; keeping the N you
had" and why, when the server and API key are unchanged but the models can't be listed; or
that the provider wasn't reloaded, which it retries within about 30 s. If the server half
didn't answer, restart OpenCode. Changing the server asks first, then removes the saved API key
and session token, revokes the API key this computer created and signs that session out. Forget
saved settings revokes the API key this computer created (not a pasted one), signs the session
out and deletes the settings file.

OpenCode returns provider settings to any client authenticated to the OpenCode server, so the
provider's settings hold no API key: the plugin's server half adds it to each of the provider's
model requests. OpenCode's stateless generation (`POST /api/experimental/generate/text`, and
plugins' `ctx.experimental.generate.text`) skips that step, so with a Token Splitwise model it
sends no key and the server answers HTTP 401.

A user keeps at most 50 sessions; a sign-in beyond that ends the oldest, which can sign the
plugin out. Then paste a new session token in Settings.

### Environment variables and `opencode.json`

The environment variables still work and win over saved values. The plugin reads them when
OpenCode starts, so restart OpenCode after changing one. Settings shows where each value comes
from and does not edit one set in the environment.

| Variable | Needed for | Value |
|---|---|---|
| `TOKEN_SPLITWISE_URL` | everything | The server URL, as above |
| `TOKEN_SPLITWISE_API_KEY` | the provider | A `tsk_…` proxy key |
| `TOKEN_SPLITWISE_SESSION_TOKEN` | commands and notifications | A session token |

The server URL comes from `TOKEN_SPLITWISE_URL`, then the saved settings, then the option
`serverUrl`, in the entry's object form
`{ "package": "file:///…", "options": { "serverUrl": "https://…" } }`. Each secret comes from
its variable, then the saved settings. A saved API key or session token is used only while the
server URL in effect is the one it was saved with. `TOKEN_SPLITWISE_API_KEY` and
`TOKEN_SPLITWISE_SESSION_TOKEN` are used only with a server URL from `TOKEN_SPLITWISE_URL` or the
saved settings, never one from the option, which a project's own `opencode.json` can set; a
warning says when one was not used. Secrets are never read from
`opencode.json`: an unknown option, a secret included, leaves the plugin unconfigured.

### The settings file

Settings saves to `$XDG_DATA_HOME/token-splitwise/plugin.json`, or to
`~/.local/share/token-splitwise/plugin.json` when `XDG_DATA_HOME` is unset or not an absolute
path. The file is written with mode 0600 in a 0700 directory. The plugin ignores it if it is not
a regular file (a symlink, for example), is owned by another user, can be read or changed by
other users (`chmod 600` fixes that), is larger than 16 KiB, cannot be read, is not valid JSON,
or has an unsupported version or a field of the wrong type. A warning toast names the file and
the reason: in the TUI when it starts, on each command and when Settings opens; in the desktop
app once, as a configuration warning. The web UI shows none.

### Desktop app and web UI

The OpenCode web UI loads only the provider: the shared models work there, and the commands are
TUI-only. The desktop app also shows notifications and configuration warnings as toasts, and has
the commands (see below). Set the plugin up in the TUI, or with the environment variables or the
settings file. The provider rereads the settings every 30 seconds, so a saved change reaches the
GUI within about 30 s without a restart.

In the desktop app, notifications need a session token. When the first window opens, a toast
counts the unread ones, if any; then they arrive as toasts, several within half a second as one,
as in the TUI. For a share request the plugin also asks the app for attention; OpenCode then
plays its notification sound and, while no app window has focus, raises a system notification,
as its notification settings allow. Those that arrived while the app was closed are counted, not
shown one by one. Nothing is marked read. Notifications stop for the same reasons as in the TUI,
with one warning toast, until another session token or server is saved. A configuration problem,
such as no API key, an invalid setting, a refused key or an unreachable server, shows once as a
warning toast, and again when the settings change.

With a session token set, the dashboard follows the theme and light or dark mode last reported
by the TUI (its `/theme` choice) or the desktop app (its saved theme); it does not follow the web
UI's.

The plugin adds **Open Token Splitwise dashboard** to the desktop app's command palette (in
OpenCode, Ctrl+K or Ctrl+Shift+P; ⌘ on macOS). It opens the server's dashboard in your browser;
without a server URL it shows a warning toast instead. The plugin gives it no shortcut; OpenCode
lets you add one in Settings › Shortcuts.

The palette also lists **Borrow**, **Lend**, **Splitwise** and **Friends** under **Token
Splitwise**, and the composer offers them as `/borrow`, `/lend`, `/splitwise` and `/friends`.
They are the TUI's commands, shown in OpenCode's own dialogs. One runs at a time per window:
another one only shows a toast while it runs. A dialog left unanswered for 10 minutes ends its
command. Without a server or a session token, or with an invalid setting, they show a warning
toast instead of the Settings menu. Settings, and Lend's **Share a provider from OpenCode**,
stay in the TUI.

The commands' dialogs run in the plugin's server half over OpenCode's local RPC, which OpenCode
protects with its server password. Any client authenticated to that OpenCode server can drive
them, as it could already run tools and shell through OpenCode.

The session token and the API key stay in the server half. The desktop app's window loads
OpenCode's provider and model lists, and the Token Splitwise provider's settings in them hold no
key (see [Set it up](#set-it-up)).

To give the OpenCode service the environment variables, run
`opencode service set env <name> <value>` for each, or set them in the environment the service
starts with, then run `opencode service restart`. `XDG_DATA_HOME` must be the same for the TUI
and the service, or they use different settings files.

### Using it

The provider `token-splitwise` offers the models `GET /v1/models` returns, at most 200, a
borrowed one as `token-splitwise/<share_id>/<model>`. Each is named
`<model> · <owner>'s <provider>` (`<model> · Your <provider>` for your own). When two of your
shares of one owner's provider offer the same model, each name ends with what tells them apart,
from the share's end and USD cap that `GET /v1/models` reports: ` · until <end>`, else
` · $<limit> limit` (or ` · no USD cap`), else ` · share <last 4 characters of the share id>`.
Each model comes with the context and output limits, tool use and image input the server
reports, or OpenCode's defaults where it reports none. Without the API key or with an invalid
setting it is not added. With a session token but no API key, the TUI shows the toast "To use
models shared with you, add an API key in /splitwise → Settings." when it starts and after each
change in Settings; that check also warns if the server refuses the key or can't be reached. The
desktop app shows the reason as a warning toast. The web UI shows no message: the shared models
are just missing.

If the model set for the agent or in `opencode.json` is a `token-splitwise` model missing from
the list, OpenCode uses another model without saying so; the TUI then shows a warning toast,
once per session, naming both.

| Command | Does |
|---|---|
| `/borrow` | Lists providers shared with you, one row for each share you can use now, each with its own USD left and end. A ready one offers How to use it, which names its models as `/models` shows them, or Ask for different terms; Ask asks the owner for models, 1, 7 or 30 days, an optional USD limit, under Advanced an optional UTC start time (the days count from it), request limit and output cap (none for a ChatGPT Codex provider), and an optional message; an Ask on a ready share, one that needs a request, or a paused one starts from that share's terms, including its request limit and output cap. When the owner proposes different terms, shows them (a row that cannot fit them all ends with how many more there are) and accepts or declines them |
| `/lend` | Shares a provider with a friend or group for 1, 7 or 30 days with an optional USD limit, usable right away or on request; modifies (models, period, USD limit), pauses, resumes or revokes a share; and accepts or declines a request, or counters it with models, 1, 7 or 30 days and a USD limit. Providers are registered on the dashboard, or from OpenCode (see below) |
| `/splitwise` | Shows balances, recent expenses and Activity (your recent notifications, without marking them read), records a payment to a friend or to a member of a group you owe, and confirms or rejects one to you. Settings is here too |
| `/friends` | Accepts or declines a friend request, sends one by handle and removes a friend. Lists your groups and their members, adds a friend to a group, removes a member or leaves, and creates a group |

A long list shows its first items and says so in its title; the dashboard has the rest.

#### Sharing a provider from OpenCode

`/lend` → **Share a provider from OpenCode** registers one of your OpenCode API keys or
subscription sign-ins on the server, then continues as **Share a provider**. It lists, under
**Ready to share**:

- an Anthropic or OpenAI API key on the official API (one with a custom base URL is not
  shared), and a provider from your own `opencode.json` that OpenCode serves with its
  OpenAI-compatible package, with an https `baseURL`;
- **GitHub Copilot** signed in with OpenCode;
- **ChatGPT (Codex)** signed in with OpenCode's ChatGPT browser or device login. OpenCode renews
  its short-lived token; the plugin never does. While the TUI runs with a session token for that
  server, the plugin checks every minute and sends the server the renewed token when it changes,
  waiting up to 16 minutes after failures, so borrowers can use it only while your OpenCode
  runs. Codex shares have no output cap;
- **OpenCode Go** with a Go key only.

For Copilot and Go, each model goes on the API OpenCode uses for it; models OpenCode serves
through Google's package, and non-chat models, are left out.

Each comes with its chat models, at most 100, all ticked; untick any to leave them out. The
confirmation names the provider, kind, base URL, model count and visibility (private; change it
on the dashboard). For an Anthropic, OpenAI or OpenAI-compatible key it says the key will be
stored encrypted on the server; for Copilot, Codex or Go it says your subscription login will be
shared and your provider's terms may not allow sharing an account, plus, for Codex, that
borrowers can use it only while your OpenCode keeps the login fresh, and for Copilot, that it
shares your GitHub sign-in until you revoke it on GitHub. If the server already has a provider
with the same kind, name and base URL, it offers that one instead and sends no key; for Codex,
the plugin then sends that provider your current sign-in while the TUI runs.

Under **Not shared from OpenCode** it lists, with the reason, an OpenCode account sign-in (add
a Go key instead), ChatGPT token sharing, Claude and other sign-ins, and a provider without an
https base URL or without a key OpenCode shows. Its last row, **Env var keys**, says to add on
the dashboard the keys OpenCode reads from environment variables itself, such as
`ANTHROPIC_API_KEY`. A key OpenCode shows, from `opencode.json` or saved with
`opencode auth login`, is offered. Other OpenCode providers, such as DeepSeek, are not listed.
Keys and tokens are read through OpenCode's own API, never from its files, and are not shown,
logged or saved by the plugin: only the access token goes to the server, never a refresh token
or account details beyond the ChatGPT account id Codex needs. This is TUI-only: the desktop
app's Lend can't share a provider from OpenCode, and it keeps no Codex sign-in fresh.

Without a server or a session token, or with an invalid setting, `/borrow`, `/lend` and
`/friends` show no error: they open a menu titled with what is missing ("Token Splitwise is not
set up:" and the reason, or "Token Splitwise has no session token yet.") whose one item opens
Settings. `/splitwise` always opens; until the server accepts the session token, its only item
is Settings. Any other failure of a command shows one error toast saying why.

Notifications need a session token: with a server set but no token, a warning toast says "Token
Splitwise notifications are off" when the TUI starts and after each change in Settings. They
arrive as toasts, several within half a second as one. The first start toasts the number of
unread ones; later starts toast those that arrived while OpenCode was closed. Changing the
server or session token counts as a first start. Nothing is marked read. A dropped stream, a
server error, a 408 or a 429 reconnects with backoff. Any other 4xx stops notifications with one
warning toast saying why: the session token expired or was revoked (401, 403), the server has no
event stream (404, 405), or another HTTP status. They start again after any change in Settings,
or when OpenCode restarts.

## Environment variables

Names and safe placeholders are in `.env.example`. Copy it to `.env` (git-ignored) only for
Docker Compose, then `chmod 600 .env`: it holds the database password and the credential
encryption key. In the Required column, "yes" means the server refuses to start without the
value, and so does `deploy/compose.yaml`; "Compose" means only `deploy/compose.yaml` does.

| Variable | Required | Read today | Purpose |
|---|---|---|---|
| `TS_HTTP_ADDR` | no, default `127.0.0.1:8080` | server | Listen address. Compose overrides it with `0.0.0.0:8080` inside the container. |
| `TS_PUBLIC_URL` | yes | server | Base URL the dashboard and plugin use to reach the server; its origin is always allowed |
| `TS_ALLOWED_ORIGINS` | no | server | More exact origins, comma-separated, for CORS and the cookie `Origin` check; `http://localhost:5173` for the Vite dev server |
| `TS_DATABASE_URL` | yes | server | PostgreSQL connection string; host is `db` under Compose. The server turns JIT off on each connection unless this URL sets `jit`, as `jit=on` or `options=-c%20jit%3Don` |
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
| `TS_UPSTREAM_TEST_BASE_URL` | no, tests only, never set | server | Loopback URL of a mock upstream that replaces every fixed or default provider base; its `host:port` must be in `TS_UPSTREAM_ALLOW_INSECURE_HOSTS`, else the server refuses to start. Never set in a shared deployment. |
| `TS_CREDENTIAL_ENCRYPTION_KEY` | yes | server | Base64 of 32 bytes; encrypts stored upstream credentials, so losing it loses them |
| `TS_LOG_LEVEL` | no, default `info` | server | `debug`, `info`, `warn` or `error` |
| `TS_PERSIST_REQUEST_BODIES` | no, default `false` | server | Body persistence is not implemented; the server refuses to start with `true` |
| `VITE_API_BASE_URL` | no | dashboard build | Management API base URL, compiled into the dashboard; unset, it is same-origin `/api` |
| `TS_TEST_DATABASE_URL` | tests only | Go tests | PostgreSQL server for integration tests (above) |

Every `VITE_*` variable is compiled into the browser bundle and is therefore public. Never
put a provider key, signing key, admin token or any other secret behind that prefix.
