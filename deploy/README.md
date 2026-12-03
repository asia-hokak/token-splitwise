# Deploying Token Splitwise

The deployment is two containers from `compose.yaml` at the repository root:

| Service | Image | Exposure |
|---|---|---|
| `server` | built from `Dockerfile`: static Go binary + compiled dashboard on distroless, uid 65532 | publishes `${TS_PUBLISH_ADDR:-127.0.0.1:8080}` -> 8080 |
| `db` | `postgres:18-alpine`, uid 70, data in the `pgdata` volume | none: only on the `internal: true` network |

Both containers run with a read-only root filesystem, all capabilities dropped and
`no-new-privileges`. No reverse proxy, cache or orchestrator is involved.

All commands below run from the repository root.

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
   | `TS_CREDENTIAL_ENCRYPTION_KEY` | `openssl rand -base64 32`. **Back it up separately from the database** (see Key rotation). |
   | `TS_TOKEN_SIGNING_KEY` | `openssl rand -base64 32` |
   | `TS_PUBLIC_URL` | The URL users type, e.g. `https://splitwise.example.org`. |
   | `TS_PUBLISH_ADDR` | Optional. Defaults to `127.0.0.1:8080`. Do not set a non-loopback address until TLS is configured. |

   `TS_HTTP_ADDR` in `.env` is for running the server outside Docker. Compose ignores it and
   sets `0.0.0.0:8080` inside the container. Only the variables listed in `compose.yaml` reach
   a container, so the server never sees `POSTGRES_PASSWORD` directly.

3. Build and start, waiting for the database health check:

   ```sh
   docker compose up -d --build --wait
   curl -fsS http://127.0.0.1:8080/healthz   # {"status":"ok"}
   ```

## Network exposure and HTTPS

- The database publishes no port and is attached only to an `internal` network, so no other
  host can reach it. The Docker host itself can still reach the container's bridge IP, which
  is normal Linux bridge behaviour.
- The server is published on loopback by default. To serve other machines, terminate TLS in
  the server itself. A reverse proxy is out of scope by design.

### Server-side TLS (to be implemented in the server)

The server does not speak TLS yet. Until it does, keep `TS_PUBLISH_ADDR` on loopback and
reach it over an SSH tunnel (`ssh -L 8080:127.0.0.1:8080 host`) or a private network.

Proposed contract for the server (the variables are already in `.env.example`):

| Variable | Meaning |
|---|---|
| `TS_TLS_CERT_FILE` | Path inside the container to a PEM certificate chain. When set together with `TS_TLS_KEY_FILE`, the server serves HTTPS only on `TS_HTTP_ADDR`. |
| `TS_TLS_KEY_FILE` | Path inside the container to the matching PEM private key. Setting only one of the pair is a startup error. |

Expected server behaviour: TLS 1.2 minimum, certificate re-read when the files change (so
renewal needs no restart), HSTS once TLS is on.

Once it exists, deploy it with a local override file that is not committed. Certificates
must be readable by uid 65532.

```yaml
# compose.override.yaml
services:
  server:
    environment:
      TS_TLS_CERT_FILE: /run/tls/fullchain.pem
      TS_TLS_KEY_FILE: /run/tls/privkey.pem
    volumes:
      - /etc/token-splitwise/tls:/run/tls:ro
```

Then set `TS_PUBLISH_ADDR=0.0.0.0:443` and `TS_PUBLIC_URL=https://<host>` in `.env`. The
container keeps listening on 8080, so it needs no privileged port. Obtain and renew
certificates with any ACME client on the host that writes to the mounted directory.

## Upgrade

1. Take a backup and verify it (next section).
2. Keep the running image for rollback, then rebuild and restart:

   ```sh
   docker tag token-splitwise:local token-splitwise:rollback
   git pull
   docker compose build --pull
   docker compose pull db
   docker compose up -d --wait
   curl -fsS http://127.0.0.1:8080/healthz
   ```

3. Rollback: `docker tag token-splitwise:rollback token-splitwise:local && docker compose up -d`.
   If the new version changed the schema, the old binary may not run against it. Restore the
   backup taken in step 1.

`postgres:18-alpine` stays on major version 18, so `docker compose pull db` only brings
minor and security releases. A major PostgreSQL upgrade cannot reuse the data volume.
Instead: dump, stop, point `compose.yaml` at the new major, start on a new empty volume,
restore.

## Backup

`pg_dump` runs inside the `db` container using that container's own credentials, so no
password appears on the host command line:

```sh
mkdir -p backups && chmod 700 backups
umask 077
docker compose exec -T db sh -c 'pg_dump -U "$POSTGRES_USER" -d "$POSTGRES_DB" --format=custom' \
  > "backups/token-splitwise-$(date -u +%Y%m%dT%H%M%SZ).dump"
```

Verify the file is a readable archive:

```sh
docker compose exec -T db pg_restore --list < backups/<file>.dump > /dev/null
```

It exits 0 for a valid archive and fails with `input file is too short` or `does not appear
to be a valid archive` otherwise. It reads only the table of contents; the rehearsal under
Restore is what proves the data comes back.

- The dump is consistent while the server is running; there is no need to stop it.
- It contains user data, balances and upstream credentials. The credentials are encrypted
  with `TS_CREDENTIAL_ENCRYPTION_KEY`. Treat the file as sensitive and copy it off the host.
  Keep the key in a separate place (for example a password manager), never next to the dumps.
- Suggested retention: daily for 7 days, weekly for 4 weeks, monthly for 6 months. Run it
  from the host's cron or a systemd timer. Prune on the same schedule.
- An untested backup is a hope. Restore into a scratch stack at least monthly (below).

## Restore

```sh
docker compose stop server
docker compose exec -T db sh -c \
  'pg_restore -U "$POSTGRES_USER" -d "$POSTGRES_DB" --clean --if-exists --no-owner --exit-on-error' \
  < backups/<file>.dump
docker compose start server
```

`--clean` drops only objects that are in the dump. Tables created after the backup, for
example by a newer migration, survive the restore. To roll back a schema change, verify
the backup, run `docker compose down -v` to delete the volume, then rebuild as below.

To rebuild from nothing (a lost host or volume), restore `.env` with the **same**
`TS_CREDENTIAL_ENCRYPTION_KEY`. Then run `docker compose up -d --wait db`, run the
`pg_restore` above, and finally `docker compose up -d --wait`.

To rehearse a restore without touching production, start only `db` under a separate
project name. It publishes no port and gets its own volume, which `down -v` deletes:

```sh
docker compose -p ts-restore-test up -d --wait db
docker compose -p ts-restore-test exec -T db sh -c \
  'pg_restore -U "$POSTGRES_USER" -d "$POSTGRES_DB" --clean --if-exists --no-owner --exit-on-error' \
  < backups/<file>.dump
docker compose -p ts-restore-test exec -T db sh -c 'psql -U "$POSTGRES_USER" -d "$POSTGRES_DB" -c "\dt"'
docker compose -p ts-restore-test down -v
```

## Key rotation caveats

- `TS_CREDENTIAL_ENCRYPTION_KEY` encrypts every stored upstream provider credential.
  - Losing it makes those credentials unrecoverable. Backups do not help, because the dumps
    hold only ciphertext. Users would have to register their providers again.
  - Changing it in `.env` without re-encrypting existing rows makes every stored credential
    undecryptable. Rotation needs a server-side re-encrypt step that does not exist yet. Until
    then, rotate only by re-registering providers.
  - Keep old keys as long as any backup encrypted under them is retained.
- `TS_TOKEN_SIGNING_KEY`: rotating it invalidates every live session and token; users sign in
  again. Rotate it immediately if it may have leaked.
- `POSTGRES_PASSWORD`: the image applies it only when the volume is first initialised.
  Changing `.env` later does not change the database role. Run `ALTER ROLE ... PASSWORD`
  inside `db`, then update `POSTGRES_PASSWORD` and `TS_DATABASE_URL` together and restart.

## Known gaps

- The server image has no shell, so neither the image nor Compose health-checks the server.
  Compose reports it as running, not healthy. Proposed fix: a `healthcheck` mode in the
  server binary that GETs `/healthz` on loopback and exits 0 or 1, so Compose can call
  `["/app/server", "healthcheck"]`.
- The server does not read `TS_DASHBOARD_DIR` (set to `/app/dashboard` in the image) or the
  TLS variables yet. They are proposals for the server to adopt.
- How schema migrations run (on startup or as a separate command) is decided by the storage
  work. This guide assumes they run on server startup.
