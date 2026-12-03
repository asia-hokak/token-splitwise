# token-splitwise

Self-hosted LLM resource sharing and expense management, in the shape of Splitwise: register
the upstream providers you are authorized to use, share them with friends or groups under
explicit limits, and let the server forward requests, enforce access and account for every
request in USD.

OpenCode is the primary client. A responsive dashboard covers desktop and mobile.

> **Status: early.** The v0 API contract, the SDK, the deployment files and CI exist; the
> server is still a skeleton. See [Current state](#current-state).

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
cp .env.example .env     # then fill in the CHANGE_ME values
bun install              # installs every workspace
(cd src/server && go build -o /dev/null ./...)
```

Generate `TS_CREDENTIAL_ENCRYPTION_KEY` with `openssl rand -base64 32`. `.env` is git-ignored;
it must never be committed.

- [docs/install.md](docs/install.md): local development, tests against a throwaway
  PostgreSQL, environment variables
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
docs/                    product, architecture, API and deployment docs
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
| Deployment (`deploy/`) | done; server-side TLS and a server health check pending |
| CI (`.github/workflows/ci.yml`) | Go, Bun, image build and secret scan |
| Server | skeleton: reads `TS_HTTP_ADDR`, serves `GET /healthz` |
| Storage and accounting | initial schema, migration runner and USD arithmetic exist as packages, not yet wired into the server |
| Proxy, resources, auth, management API | in progress, not on `main` |
| Dashboard (`src/dashboard`) | shell on `main`: layout, sidebar, theming, data table and state components, with tests; every page is a placeholder |
| `tests/` | black-box e2e and security suites on `main`, run against a server via `tests/scripts/e2e-env.sh` |
| OpenCode plugin (`src/opencode-plugin`) | provider on `main`: adds the proxy's `/v1` models to OpenCode, with tests; slash commands and notifications planned |

## Security

Upstream provider credentials are encrypted at rest and never disclosed to borrowers; proxy
API keys are hashed. Prompts and responses are not persisted by default. Report a
vulnerability privately rather than in a public issue.

## License

Not yet chosen.
