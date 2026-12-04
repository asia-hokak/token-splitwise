# Deploying Token Splitwise

The deployment is two containers from `deploy/compose.yaml`:

| Service | Image | Exposure |
|---|---|---|
| `server` | built from `deploy/Dockerfile`: static Go binary + compiled dashboard on distroless, uid 65532 | publishes `${TS_PUBLISH_ADDR:-127.0.0.1:8080}` -> 8080 |
| `db` | `postgres:18-alpine`, uid 70, data in the `pgdata` volume | none: only on the `internal: true` network |

Both containers run with a read-only root filesystem, all capabilities dropped and
`no-new-privileges`, and each keeps its log in five 10 MB `json-file` files, overriding the
Docker daemon's default log driver. The server is also capped at 1 GiB of memory and 256
processes.
No reverse proxy, cache or orchestrator is involved.

All commands below run from the repository root, where `.env` lives. Each `docker compose`
command names both files: `-f deploy/compose.yaml --env-file .env`. Without `--env-file`,
Compose looks for `.env` in `deploy/` and refuses to start on the missing values.

Before tagging a release, run `deploy/release-check.sh` on a clean checkout. It needs
Docker with Compose, `go`, `bun`, `jq`, `curl`, `openssl` and `git`, and runs these gates
in order: `clean-checkout`, `bun-install`, `bun-lint`, `bun-typecheck`, `bun-test`,
`bun-build`, `bun-format-check`, `sdk-check-generated`, `black-box`, `go-fmt`, `go-vet`,
`go-build`, `go-test-race`, `db-private`, `compose-services`, `pinned-images`, `image`,
`compose`, `dashboard`, `backup-restore`, `tls`. Its containers, volume and image are
throwaway: `backup-restore` wipes and restores its own stack's volume, never the
operator's. The secret scan runs only in CI.

## First run

1. Copy the template and lock it down:

   ```sh
   cp .env.example .env
   chmod 600 .env
   ```

2. Fill in `.env`. Compose refuses to start while any required value is empty.

   | Variable | How to set it |
   |---|---|
   | `POSTGRES_PASSWORD` | `openssl rand -hex 32`. Use hex: base64 can contain `/` and `+`, which break the URL below. |
   | `TS_DATABASE_URL` | `postgres://<POSTGRES_USER>:<POSTGRES_PASSWORD>@db:5432/<POSTGRES_DB>?sslmode=disable`. The host is `db`, not `localhost`. `sslmode=disable` is acceptable only because this traffic never leaves the internal Compose network. |
   | `TS_CREDENTIAL_ENCRYPTION_KEY` | `openssl rand -base64 32`. **Back it up separately from the database** (see [The encryption key](#the-encryption-key)). |
   | `TS_PUBLIC_URL` | The URL users type, e.g. `https://splitwise.example.org`. |
   | `TS_PUBLISH_ADDR` | Optional. Defaults to `127.0.0.1:8080`. Do not set a non-loopback address without TLS (see below). |
   | `TS_ALLOWED_ORIGINS` | Optional. More exact origins (`scheme://host[:port]`, no path or wildcard), comma-separated, for CORS and the cookie `Origin` check. The origin of `TS_PUBLIC_URL` is always allowed. |
   | `TS_LOG_LEVEL` | Optional. `debug`, `info`, `warn` or `error`; defaults to `info`. |
   | `TS_PERSIST_REQUEST_BODIES` | Optional. Leave it `false`: body persistence is not implemented, and the server refuses to start with `true`. |
   | `TS_UPSTREAM_HEADER_TIMEOUT` | Optional. Go duration within which an upstream must send response headers; defaults to `300s`. |
   | `TS_UPSTREAM_IDLE_TIMEOUT` | Optional. Go duration after which a silent upstream response is cut off; defaults to `120s`. |
   | `TS_UPSTREAM_MAX_DURATION` | Optional. Go duration that caps how long one proxied request may run, whatever the upstream sends; defaults to `60m`. |
   | `TS_TRUSTED_PROXIES` | Optional; leave it empty unless a reverse proxy fronts the server. Comma-separated IPs or CIDRs whose `X-Forwarded-For` the server believes. Which address to set is under [Trusted proxies](#trusted-proxies). |

   `TS_HTTP_ADDR` in `.env` is for running the server outside Docker. Compose ignores it and
   sets `0.0.0.0:8080` inside the container. Only the variables listed in
   `deploy/compose.yaml` reach a container, so the server never sees `POSTGRES_PASSWORD`
   directly. `TS_DASHBOARD_DIR` in `.env` has no effect either: the image sets
   `/app/dashboard`.

3. Build and start, waiting for the database and server health checks:

   ```sh
   docker compose -f deploy/compose.yaml --env-file .env up -d --build --wait
   curl -fsS http://127.0.0.1:8080/healthz   # {"status":"ok"}
   ```

## Network exposure and HTTPS

- The database publishes no port and is attached only to an `internal` network, so no other
  host can reach it. The Docker host itself can still reach the container's bridge IP, which
  is normal Linux bridge behaviour.
- The server is published on loopback by default and serves plain HTTP.
- The register and login rate limits are per client IP, taken from the connection's source
  address. `X-Forwarded-For` is ignored unless that address is in `TS_TRUSTED_PROXIES`;
  then the rightmost hop not in the list is the client. Docker's userland proxy, which by
  default carries connections to a loopback published port and IPv6 traffic into this
  IPv4-only container, makes every such client appear from one IP, so they all share those
  limits.

> **Never publish the server on a non-loopback address without TLS.** Plain HTTP sends
> passwords, session cookies and API keys in clear text. Either enable the server's own TLS
> below, or keep `TS_PUBLISH_ADDR` on loopback and put a TLS-terminating reverse proxy or an
> SSH tunnel (`ssh -L 8080:127.0.0.1:8080 host`) in front of it.

### Trusted proxies

`TS_TRUSTED_PROXIES` lists the addresses the server sees a reverse proxy connect from. Leave
it empty for an SSH tunnel, which adds no `X-Forwarded-For`. Never set `0.0.0.0/0` or
`::/0`: anyone could then pick their own address.

- Server run directly on the host, proxy on the same host: `127.0.0.1,::1`.
- Under Compose, a proxy on the host reaches the published loopback port through Docker,
  and the server sees the gateway of the stack's `egress` network, not `127.0.0.1`. Find it
  with `docker network inspect deploy_egress --format '{{range .IPAM.Config}}{{.Gateway}} {{end}}'`
  (the prefix is the Compose project name), e.g. `172.18.0.1`, and check it again after a
  `down`, which recreates the network. `127.0.0.1` never matches there, so the header is
  silently ignored.
- Trusting that gateway is safe only while `TS_PUBLISH_ADDR` is a loopback address. Docker
  forwards clients of the published port from it too, so with the port exposed publicly
  anyone can spoof their address with `X-Forwarded-For`.

### Server-side TLS

When `TS_TLS_CERT_FILE` and `TS_TLS_KEY_FILE` are both set, the server serves HTTPS only
(TLS 1.2 minimum, with HSTS) on its single port. A plain HTTP request gets `400 Client sent
an HTTP request to an HTTPS server`. Setting only one of the pair is a startup error. The
server also sends HSTS without its own TLS when `TS_PUBLIC_URL` is `https://`, as behind a
TLS-terminating proxy.

1. Put the PEM certificate chain and private key in one host directory, for example
   `/etc/token-splitwise/tls`. They must be regular files: certbot's `live/` directory holds
   symlinks into `archive/` that do not resolve inside the container, so copy the files from a
   deploy hook instead of mounting `live/`.
2. The server runs as uid 65532 and must be able to read the key. Keep the key unreadable to
   anyone else:

   ```sh
   chmod 755 /etc/token-splitwise/tls
   chown root:65532 /etc/token-splitwise/tls/privkey.pem
   chmod 640 /etc/token-splitwise/tls/privkey.pem
   chmod 644 /etc/token-splitwise/tls/fullchain.pem
   ```

   (`setfacl -m u:65532:r privkey.pem` works too.) If the key is unreadable, the server logs
   `open /run/tls/privkey.pem: permission denied`, exits, and the health check fails.
3. In `.env`:

   ```sh
   TS_TLS_DIR=/etc/token-splitwise/tls
   TS_TLS_CERT_FILE=/run/tls/fullchain.pem
   TS_TLS_KEY_FILE=/run/tls/privkey.pem
   TS_PUBLIC_URL=https://splitwise.example.org
   TS_PUBLISH_ADDR=0.0.0.0:443
   ```

   The container keeps listening on 8080, so it needs no privileged port.
4. Add `-f deploy/compose.tls.yaml` after `-f deploy/compose.yaml` in **every** command. It
   mounts `TS_TLS_DIR` read-only at `/run/tls` and refuses to start if any of the three
   variables is empty or the directory does not exist.

   ```sh
   docker compose -f deploy/compose.yaml -f deploy/compose.tls.yaml --env-file .env up -d --build --wait
   curl -fsS https://splitwise.example.org/healthz
   ```

The health check switches to HTTPS by itself; it probes loopback, so it skips certificate
verification and trusts only the status code.

The server reads the certificate once at startup. After renewing it, restart the server:
`docker compose -f deploy/compose.yaml -f deploy/compose.tls.yaml --env-file .env restart server`.

## Upgrade

### From a checkout older than v0.1.0, with `compose.yaml` at the repository root

Compose names a stack after the directory holding its Compose file. With the file at the root
that was the checkout directory, so the database volume is `<checkout-dir>_pgdata`. From
`deploy/` the default name is `deploy`, and a plain `up` would start on a new, empty
`deploy_pgdata` volume. Before the first `up` with the new layout, pin the old name in
`.env`. It is the volume name without `_pgdata`:

```sh
docker volume ls --filter name=_pgdata                 # e.g. token-splitwise_pgdata
echo 'COMPOSE_PROJECT_NAME=token-splitwise' >> .env    # the name found above
docker compose -f deploy/compose.yaml --env-file .env config | grep -E '^name:|_pgdata'
```

### From v0.1.3

Read this once, then follow [Every upgrade](#every-upgrade). On a TLS deployment, add
`-f deploy/compose.tls.yaml` to every command as usual.

1. Take a backup with `deploy/backup.sh backup backups`. The script is new; see
   [Backups](#backups). This release adds migrations `0007` and `0008`, which the server
   applies at its first start, so keep that backup until the upgrade is verified.
2. Check `.env`. An existing one keeps working: no variable became required and no default
   changed. Look at these:
   - `TS_UPSTREAM_HEADER_TIMEOUT`, `TS_UPSTREAM_IDLE_TIMEOUT` and `TS_UPSTREAM_MAX_DURATION`
     now reach the server. Before, Compose dropped them and the server used `300s`, `120s`
     and `60m`. Each must be a positive Go duration with a unit, such as `5m`; any other
     value now stops the server at startup.
   - `TS_TRUSTED_PROXIES` is new and empty by default. Leave it empty unless a reverse proxy
     fronts the server; see [Trusted proxies](#trusted-proxies).
   - A `.env` copied from the 0.1.3 template has `TS_ALLOWED_ORIGINS=http://localhost:5173`,
     the Vite dev server. Clear it unless you use it.
   - `VITE_API_BASE_URL` was never read by the image or the server. You can delete it.
3. Run the commands under [Every upgrade](#every-upgrade). `pull db` and `build --pull` now
   fetch the images this checkout pins by digest, not the newest `postgres:18-alpine` or
   base image; see the note at the end of that section. Compose also recreates `db`,
   because its image and log settings changed; the data volume is kept.
4. Sign in to the dashboard again. The session cookie is now `__Host-ts_session`. The server
   ignores the old `ts_session` cookie and does not clear it, so every dashboard user is
   signed out once. OpenCode session tokens and `tsk_` API keys keep working.

   The sessions behind old `ts_session` cookies stay valid until they expire, 14 days after
   sign-in. To end them at once, each user can choose **Log out other sessions** under
   Settings → Security. That also ends the user's OpenCode session tokens, but not API keys.

Going back to 0.1.3 means restoring the step-1 backup and running the 0.1.3 checkout on it:
0.1.3 on the schema after `0007` and `0008` is untested. Restore before checking out 0.1.3,
which has no `deploy/backup.sh`.

Also new since 0.1.3:

- The session cookie is always `Secure`, as before. When `TS_PUBLIC_URL` is `http://` on a
  host other than `localhost` or a loopback IP, the server now logs a startup warning:
  browsers drop the cookie there, so nobody can sign in. Use HTTPS or an SSH tunnel.
- Through an SSH tunnel, `TS_PUBLIC_URL` must be the exact origin typed in the browser, or
  that origin must be listed in `TS_ALLOWED_ORIGINS`; otherwise sign-in fails the `Origin`
  check. `http://localhost:8080` and `http://127.0.0.1:8080` are different origins.
- When `TS_PUBLIC_URL` is `https://`, the server sends HSTS (`max-age=31536000`), even
  behind a TLS-terminating proxy.
- The `db` container's log is capped like the server's, at five 10 MB `json-file` files.
- After a restore, `deploy/backup.sh` prints the command that starts the server with the
  `COMPOSE_FILE`, `COMPOSE_ENV_FILES` and `COMPOSE_PROJECT_NAME` it used. It does not add
  `deploy/compose.tls.yaml`; it reminds you to.
- At startup the server logs one error if stored credentials cannot be decrypted with
  `TS_CREDENTIAL_ENCRYPTION_KEY`; see [The encryption key](#the-encryption-key).
- `TS_UPSTREAM_ALLOW_INSECURE_HOSTS` entries the upstream guard cannot parse now stop the
  server at startup.
- `deploy/release-check.sh` adds the `black-box`, `db-private`, `compose-services`,
  `pinned-images`, `dashboard`, `backup-restore` and `tls` gates and now needs `jq`. CI fails
  when a Go test is skipped.

### Every upgrade

1. Take a backup (see [Backups](#backups)).
2. Keep the running image for rollback, then rebuild and restart:

   ```sh
   docker tag token-splitwise:local token-splitwise:rollback
   git pull
   docker compose -f deploy/compose.yaml --env-file .env build --pull
   docker compose -f deploy/compose.yaml --env-file .env pull db
   docker compose -f deploy/compose.yaml --env-file .env up -d --wait
   curl -fsS http://127.0.0.1:8080/healthz
   ```

3. Rollback:

   ```sh
   docker tag token-splitwise:rollback token-splitwise:local
   docker compose -f deploy/compose.yaml --env-file .env up -d
   ```

   If the new version changed the schema, the old binary may not run against it. Restore the
   backup taken in step 1.

Base images and the Dockerfile's `# syntax=` frontend are pinned by digest, so `pull db` and
`build --pull` fetch only what this checkout pins: a newer release arrives with a `git pull`
that bumps the pin. To bump one, pull the new tag, read its digest with
`docker image inspect --format '{{json .RepoDigests}}' <image:tag>` or
`docker buildx imagetools inspect <image:tag>`, and replace the `@sha256:` part everywhere
it appears: `deploy/Dockerfile` (the `FROM` lines and the `# syntax=` line),
`deploy/compose.yaml`, `deploy/release-check.sh`, `.github/workflows/ci.yml` (including
`rhysd/actionlint` in the `docker` job's workflow lint step), `PG_IMAGE` in
`tests/scripts/e2e-env.sh`, and `docs/install.md`. The `pinned-images` gate
fails on any of these left without a digest. Bumping `golang` also means setting the same
x.y.z as `go-version` in both `setup-go` steps of `.github/workflows/ci.yml`, and the gate
checks that they match. Bumping
`postgres:18-alpine` within 18 brings minor and security releases only. A major PostgreSQL
upgrade cannot reuse the data volume. Instead: dump, stop, point `deploy/compose.yaml` at the
new major, start on a new empty volume, restore.

## Backups

`deploy/backup.sh` runs `pg_dump` and `pg_restore` inside the `db` container with that
container's own credentials, so no password appears on the host command line. It uses
`deploy/compose.yaml` and `.env` from the repository root. To point it at another stack, set
Compose's own `COMPOSE_FILE`, `COMPOSE_ENV_FILES` or `COMPOSE_PROJECT_NAME`, as the rehearsal
below does.

### The encryption key

A dump contains every stored provider credential, encrypted with
`TS_CREDENTIAL_ENCRYPTION_KEY`. It does not contain the key.

- Restoring a dump needs the same key it was taken under. Under any other key the server still
  starts and users can log in, but it logs one error at startup,
  `<n> provider credentials cannot be decrypted with TS_CREDENTIAL_ENCRYPTION_KEY (wrong key after a restore?)`,
  with their ids in `provider_ids`. Those providers show `credential_set: false`, and `/v1`
  requests through them get `502 credential_unavailable` ("The lender's credential for this
  provider can't be used; ask them to re-enter it in the dashboard.") and never reach the
  upstream.
- To recover, put the original key back in `.env` and run
  `docker compose -f deploy/compose.yaml --env-file .env up -d --wait`; no second restore is
  needed. The check runs at every start and stores nothing in the database, so the providers
  read as set again. Credentials entered while the other key was in use become unreadable in
  turn. If the original key is gone, owners re-enter each credential instead, which turns
  `credential_set` back to `true` for that provider.
- Losing the key loses every stored provider credential. No dump brings them back; users have
  to register their providers again.
- So back up the key separately from the dumps, for example in a password manager, and never
  store both in the same place. Rotation is covered in
  [Key rotation caveats](#key-rotation-caveats).

### Take a backup

```sh
deploy/backup.sh backup backups
```

This writes `backups/token-splitwise-<UTC time>.dump` with mode 600, creating `backups/`
with mode 700 if it is missing, and prints the file's path. The dump goes to a hidden
temporary file that is renamed only after `pg_restore --list` reads it back, so a failed or
invalid dump exits non-zero and leaves no `.dump` file. `pg_restore --list` reads only the
table of contents; the rehearsal below is what proves the data comes back.

- The dump is consistent while the server is running; there is no need to stop it.
- It contains user data and balances as well as the encrypted credentials. Treat the file as
  sensitive and copy it off the host.
- Suggested retention: daily for 7 days, weekly for 4 weeks, monthly for 6 months. Run it
  from the host's cron or a systemd timer and prune on the same schedule. The simplest form,
  a daily dump kept for 14 days:

  ```sh
  15 3 * * * cd /srv/token-splitwise && deploy/backup.sh backup backups && find backups -name 'token-splitwise-*.dump' -mtime +14 -delete
  ```

- An untested backup is a hope. Rehearse a restore at least monthly (below).

### Restore

The script refuses to run while the server is running. It starts `db` if needed, then
restores with `pg_restore --clean --if-exists --no-owner --single-transaction`, so a restore
that fails part-way rolls back and leaves the database as it was:

```sh
docker compose -f deploy/compose.yaml --env-file .env stop server
deploy/backup.sh restore backups/<file>.dump
docker compose -f deploy/compose.yaml --env-file .env up -d --wait
```

`--clean` drops only objects that are in the dump. Tables created after the backup, for
example by a newer migration, survive the restore. To roll back a schema change, verify
the backup, run `down -v` to delete the volume, then rebuild as below.
If a table created after the backup has a foreign key into a table in the dump, `--clean`
cannot drop that table and the restore fails; it rolls back and leaves the database as it
was. Use the same `down -v` rebuild.

To rebuild from nothing (a lost host or volume), restore `.env` with the **same**
`TS_CREDENTIAL_ENCRYPTION_KEY`, then run the last two commands above.

To rehearse a restore without touching production, restore under a separate project name.
Only `db` starts; it publishes no port and gets its own volume, which `down -v` deletes:

```sh
COMPOSE_PROJECT_NAME=ts-restore-test deploy/backup.sh restore backups/<file>.dump
docker compose -f deploy/compose.yaml --env-file .env -p ts-restore-test exec -T db \
  sh -c 'psql -U "$POSTGRES_USER" -d "$POSTGRES_DB" -c "\dt"'
docker compose -f deploy/compose.yaml --env-file .env -p ts-restore-test down -v
```

## Key rotation caveats

- `TS_CREDENTIAL_ENCRYPTION_KEY` encrypts every stored upstream provider credential.
  - Losing it loses them all; see [The encryption key](#the-encryption-key).
  - Changing it in `.env` without re-encrypting existing rows makes every stored credential
    undecryptable. Rotation needs a server-side re-encrypt step that does not exist yet. Until
    then, rotate only by re-registering providers.
  - Keep old keys as long as any backup encrypted under them is retained.
- `POSTGRES_PASSWORD`: the image applies it only when the volume is first initialised.
  Changing `.env` later does not change the database role. Run `ALTER ROLE ... PASSWORD`
  inside `db`, then update `POSTGRES_PASSWORD` and `TS_DATABASE_URL` together and restart.

## Known gaps

- The server image declares no `HEALTHCHECK`, because it has no shell. `compose.yaml`
  health-checks the server with `["/app/server", "healthcheck"]`, which GETs `/healthz` on
  loopback and exits 0 or 1. A bare `docker run` reports the server as running, not healthy.
- The server does not reload its TLS certificate; renewal needs a restart (see Server-side
  TLS).
- Schema migrations run on every server start, before it listens, and there is no separate
  migrate command or down-migration. Roll back a schema change by restoring a backup.
