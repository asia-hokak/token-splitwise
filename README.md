# token-splitwise

Self-hosted LLM resource sharing and expense management, in the shape of Splitwise: register
the upstream providers you are authorized to use, share them with friends or groups under
explicit limits, and let the server forward requests, enforce access and account for every
request in USD.

OpenCode is the primary client. A responsive dashboard covers desktop and mobile.

> **Status: early.** The server, dashboard, OpenCode plugin, SDK, deployment files and CI are
> on `main`. See [Current state](#current-state).

## Architecture

Four subsystems in one Bun monorepo, deployed as a modular monolith:

| Subsystem | Path | Role |
|---|---|---|
| Server | `src/server/` | Go. Proxy API, management API, events, and it serves the compiled dashboard |
| Dashboard | `src/dashboard/` | React + TypeScript + Vite + Tailwind v4 + shadcn/ui |
| OpenCode plugin | `src/opencode-plugin/` | `/borrow`, `/lend`, `/splitwise`, notifications, custom provider |
| Shared SDK | `src/sdk/` | Generated-from-contract API client, types and event interfaces |

PostgreSQL is the authoritative store. The Go server serves everything itself — no Nginx,
Caddy, Redis or Kubernetes. `contracts/openapi.yaml` is the source of truth for the HTTP
surface: it leads, and the SDK follows it, never the reverse.

## Requirements

Go 1.27+, Bun 1.4+, Docker with Compose v2+ (for PostgreSQL). No global installs are needed.

## Getting started

```sh
bun install              # installs every workspace
(cd src/server && go build -o /dev/null ./...)
cp .env.example .env     # for Docker Compose only; then fill in the empty secrets
chmod 600 .env
```

Only Docker Compose reads `.env`; see [deploy/README.md](deploy/README.md). The server reads
only its process environment, and Vite reads only `src/dashboard/.env`. `.env` is
git-ignored; it must never be committed.

- [docs/install.md](docs/install.md): local development, tests against a throwaway
  PostgreSQL, the OpenCode plugin, environment variables
- [docs/architecture.md](docs/architecture.md): how the parts fit together
- [deploy/README.md](deploy/README.md): Docker Compose deployment, backup and restore
- [docs/releasing.md](docs/releasing.md): branches, cutting and tagging releases, patch releases

## Repository layout

```text
src/                     all application source code
  server/                Go server (module root)
    cmd/server/          entrypoint
    internal/proxy/      gateway, upstream adapters
    internal/resource/   sharing, scheduling, quota
    internal/accounting/ usage, pricing, USD ledger
    internal/auth/       users, friends, groups
    internal/storage/    persistence
    internal/management/ management API, events
    migrations/          sequentially numbered, immutable once merged
  dashboard/             web dashboard
  opencode-plugin/       OpenCode integration
  sdk/                   shared API client (follows the contract)
contracts/openapi.yaml   API contract (leads the SDK)
tests/                   e2e, integration, security, performance, mocks, fixtures, scripts
deploy/                  Dockerfile, compose.yaml and the deployment guide
docs/                    architecture, local development and release docs
tmp/                     scratch space — git-ignored, never committed
```

## Conventions

- **Bun** is the package manager. No npm, pnpm or yarn lockfile.
- Money is never a float. USD amounts cross the API as exact decimal strings and are stored
  as integers; pricing source and effective version are kept with every priced row so
  historical rates stay reproducible.
- Writes stay inside the project root or `/tmp`. Scratch work, experiments and worktrees live
  in `tmp/`.
- Secrets, real `.env` files, keys, logs, build output and `tmp/` are never committed; the
  staged diff is reviewed and secret-scanned before every commit.
- Commits are Conventional Commits with a component scope; branches are
  `<type>/<scope>-<short-slug>`.

## Current state

| Area | State |
|---|---|
| Repository hygiene, env template, layout | done |
| `contracts/openapi.yaml` v0 | in use; the SDK is generated from it |
| SDK (`src/sdk`) | typed client, event stream reader, money helpers, with tests |
| Deployment (`deploy/`) | done; `compose.yaml` health-checks the server with `/app/server healthcheck` and caps its memory and pids; `deploy/compose.tls.yaml` adds optional server-side TLS |
| CI (`.github/workflows/ci.yml`) | Go (gofmt, vet, govulncheck, race tests, build); Bun (install, audit, generated SDK check, lint, format, typecheck, test, build); workflow lint; shell lint; image build and Compose smoke test; black-box suites in 3 shards; secret scan |
| Server (`src/server`) | proxy (`/v1`), management API and event stream (`/api`), auth, resources, accounting. Applies migrations and loads rate cards on startup, serves the dashboard from `TS_DASHBOARD_DIR`, and serves HTTPS when `TS_TLS_CERT_FILE` and `TS_TLS_KEY_FILE` are set |
| Dashboard (`src/dashboard`) | sign-in, sign-up, Borrow, Lend, Splitwise, Notifications and Settings pages, with tests |
| `tests/` | black-box e2e, integration, security and performance suites. `tests/scripts/gate.sh <server-worktree>` runs every test file, each live one against a fresh server; it needs Docker, Go, Bun, `curl`, `openssl` and `timeout`. `tests/scripts/e2e-env.sh` runs one command against a single server |
| OpenCode plugin (`src/opencode-plugin`) | provider for the proxy's `/v1` models, `/borrow`, `/lend` and `/splitwise` commands, and notification toasts from `/api/events`, with tests |

## Security

Upstream provider credentials are encrypted at rest and never disclosed to borrowers; proxy
API keys are hashed. Prompts and responses are not persisted by default. Report a
vulnerability privately rather than in a public issue.

## License

Not yet chosen.
