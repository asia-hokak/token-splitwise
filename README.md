# token-splitwise

Share your LLM API access with friends, and split the bill like Splitwise.

You add the upstream providers you are allowed to use (an Anthropic, OpenAI or other
OpenAI-compatible key, or a GitHub Copilot, ChatGPT (Codex) or OpenCode Go subscription shared
from OpenCode) and share them with friends or groups, with limits on requests, dollars and time.
Borrowers use the shared models from OpenCode or any OpenAI-compatible client. The server
forwards each request, enforces the limits and records the cost in USD, so everyone can settle
up later.

Your provider keys are encrypted on the server and never shown to borrowers.

## 1. Run the server

You need Docker with Compose v2. From the repository root:

```sh
cp .env.example .env
chmod 600 .env
```

Fill in the three empty secrets in `.env`, and set `TS_PUBLIC_URL`:

| Variable | Value |
|---|---|
| `POSTGRES_PASSWORD` | output of `openssl rand -hex 32` |
| `TS_DATABASE_URL` | `postgres://token_splitwise:<POSTGRES_PASSWORD>@db:5432/token_splitwise?sslmode=disable` |
| `TS_CREDENTIAL_ENCRYPTION_KEY` | output of `openssl rand -base64 32`. **Back it up separately**: without it, stored provider keys cannot be decrypted |
| `TS_PUBLIC_URL` | the address people will open, e.g. `http://localhost:8080` |

Start it:

```sh
docker compose -f deploy/compose.yaml --env-file .env up -d --build --wait
curl -fsS http://127.0.0.1:8080/healthz   # {"status":"ok"}
```

It listens on `127.0.0.1:8080` only. To let other machines in, set up HTTPS first; see
[deploy/README.md](deploy/README.md), which also covers backups, upgrades and reverse
proxies.

## 2. Use the dashboard

Open `TS_PUBLIC_URL` in a browser and sign up.

1. **Settings → Friends / Groups:** add friends by handle, or make a group.
2. **Lend:** add a provider (its base URL, key and models), then **Share** it with a friend
   or group. Pick the models, how long, an optional request or USD limit, and whether
   they can use it right away or must ask first.
3. **Borrow:** see what is shared with you. **Use** gives you the model ids; **Ask** requests
   access when the lender wants to approve first.
4. **Splitwise:** see who owes whom, record a payment, and confirm payments made to you.

## 3. Use it from OpenCode

The plugin works with OpenCode 2.4.1 (sharing a provider from OpenCode needs 2.4.4) and is not
published yet. Run `bun install` once in this repository, then add the plugin to your
`opencode.json`:

```json
{ "plugins": ["file:///absolute/path/to/token-splitwise/src/opencode-plugin"] }
```

In the OpenCode TUI, run `/splitwise` and choose **Settings**:

1. **Server**: your `TS_PUBLIC_URL`, such as `http://localhost:8080`.
2. **Session**: paste a session token from the dashboard's Settings → API keys → Connect
   OpenCode.
3. **API key**: paste a `tsk_...` key from the dashboard's Settings → API keys → Create, or
   choose **Create an API key for this computer**.

The values apply without a restart. The environment variables `TOKEN_SPLITWISE_URL`,
`TOKEN_SPLITWISE_API_KEY` and `TOKEN_SPLITWISE_SESSION_TOKEN` still work and win over saved
values, but need a restart. The OpenCode web UI gets the shared models only. The desktop app
also shows notifications as toasts, has an **Open Token Splitwise dashboard** command, and runs
`/borrow`, `/lend`, `/splitwise` and `/friends` in its own dialogs, except Lend's share from
OpenCode and Settings, which stay in the TUI. See
[docs/install.md](docs/install.md#opencode-plugin).

Then in OpenCode:

| | |
|---|---|
| `/models` | borrowed models appear as `token-splitwise/<share>/<model>` |
| `/borrow` | see what is shared with you, or ask for access |
| `/lend` | share a provider (also from OpenCode), modify, pause or revoke a share, answer requests |
| `/splitwise` | balances, expenses, activity, record or confirm a payment |
| `/friends` | friend requests, friends and groups |

Notifications (new shares, requests, limits almost used, payments) show up as toasts.

**Other clients:** any OpenAI-compatible client works with base URL `<TS_PUBLIC_URL>/v1`
and your `tsk_...` key as the API key.

## Documentation

- [deploy/README.md](deploy/README.md): deployment, HTTPS, backup and restore, upgrades
- [docs/install.md](docs/install.md): local development, every environment variable, the
  plugin in detail
- [docs/architecture.md](docs/architecture.md): how the parts fit together
- [docs/releasing.md](docs/releasing.md): branches and releases
- [CHANGELOG.md](CHANGELOG.md): what changed
- [contracts/openapi.yaml](contracts/openapi.yaml): the HTTP API

## Development

Needs Go 1.27, Bun 1.4 and Docker. Bun is the only package manager.

```sh
bun install
bun run lint && bun run typecheck && bun run test && bun run build
(cd src/server && go vet ./... && go build ./...)
bash tests/scripts/gate.sh "$PWD"          # every black-box suite, each against a fresh server
bash deploy/release-check.sh               # everything a release needs
```

| Path | What |
|---|---|
| `src/server/` | Go server: the `/v1` proxy, the `/api` management API and events, and it serves the dashboard. PostgreSQL is its only store |
| `src/dashboard/` | SolidJS dashboard (Vite, Tailwind) built from OpenCode's UI components and themes |
| `src/opencode-plugin/` | OpenCode provider, commands and notifications |
| `src/sdk/` | TypeScript client generated from `contracts/openapi.yaml` |
| `tests/` | black-box e2e, integration, security and performance suites |
| `deploy/` | Dockerfile, Compose files and the deployment guide |

The contract leads: change `contracts/openapi.yaml` first, then regenerate the SDK with
`cd src/sdk && bun run generate`. Never commit `.env`, keys, logs or `tmp/`.

## Security

Report a vulnerability privately, not in a public issue. Prompts and responses are not stored
by default.

## License

GNU Affero General Public License v3.0 only (`AGPL-3.0-only`); see [LICENSE](LICENSE).
If you run a modified version as a network service, offer its users the source of that
version. Third-party code keeps its own licence: see
[THIRD_PARTY_NOTICES.md](THIRD_PARTY_NOTICES.md).
