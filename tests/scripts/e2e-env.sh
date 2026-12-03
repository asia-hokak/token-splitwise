#!/usr/bin/env bash
set -euo pipefail
umask 077

SCRIPT_DIR=$(cd -- "$(dirname -- "${BASH_SOURCE[0]}")" && pwd -P)
ROOT=$(cd -- "$SCRIPT_DIR/../.." && pwd -P)
readonly SCRIPT_DIR ROOT
readonly ALLOWED_ORIGIN=http://localhost:5173
readonly PG_IMAGE=postgres:18-alpine
readonly PG_READY_TIMEOUT=60
readonly SERVER_READY_TIMEOUT=30
readonly FIXTURE=tests/fixtures/rate-card.sql
readonly RATE_LIMIT_CMD=(bun test tests/security/rate-limit.test.ts)

usage() {
  cat <<EOF
Usage: tests/scripts/e2e-env.sh [--with-rate-limit] <server-worktree> [-- <command...>]

Builds <server-worktree>/src/server (go build ./cmd/server), starts a throwaway $PG_IMAGE
container and the server on 127.0.0.1, applies $FIXTURE, runs the command, and
always cleans up (server, container, runtime dir), also on failure, Ctrl-C or SIGTERM.

Command and working directory:
  default:  bun test tests/e2e tests/security
  cwd:      $ROOT
            (the repo root that contains this script; a custom command runs there too)

  --with-rate-limit   after the command, run the rate-limit suite on the same server:
                        TS_E2E_RATE_LIMIT=1 ${RATE_LIMIT_CMD[*]}
                      The exit code is the command's if non-zero, else the suite's.
                      Separate-session equivalent:
                        tests/scripts/e2e-env.sh <wt> -- env TS_E2E_RATE_LIMIT=1 ${RATE_LIMIT_CMD[*]}

Exported to the command:
  TS_E2E_BASE_URL         http://127.0.0.1:<port> of the server
  TS_E2E_ALLOWED_ORIGIN   $ALLOWED_ORIGIN (the server's only CORS origin)
  TS_E2E_MOCK_PORT        loopback port the mock upstream must listen on; the server allows
                          plain http to exactly 127.0.0.1:<port>. Use sharedMockUpstream()
                          from tests/mocks/upstream.ts.
  TS_E2E_DASHBOARD_MARKER random hex in the synthetic dashboard the server serves
                          (TS_DASHBOARD_DIR=<runtime>/dashboard, a single index.html with
                          <meta name="ts-e2e-dashboard" content="<marker>">), so a test can
                          tell the SPA fallback from a JSON 404.

Server environment: only PATH, HOME, the TS_* settings generated here (fresh random keys,
loopback ports, debug logging, request bodies not persisted, no TLS, the synthetic
dashboard, the mock upstream allowed over plain http) and any other TS_*
variable already in your environment that this script does not set itself, so a test-only
server flag can be added without editing this script. TS_E2E_* is never passed to the server.
Keys and the database password are never printed or written to disk.

Environment knobs:
  TS_E2E_SKIP_FIXTURES=1  do not apply $FIXTURE (for a server that does not
                          create the schema on start)
  GOCACHE, GOMODCACHE     default to \$ROOT/tmp/cache/go-build and \$ROOT/tmp/cache/go-mod

Files: the server log is kept at \$ROOT/tmp/logs/e2e-<id>-server.log (path printed at exit);
the runtime dir \$ROOT/tmp/runtime/e2e-<id>/ is removed.

Exit status: the command's; 1 if setup fails; 2 on a usage error; 130/143 on INT/TERM.
EOF
}

log() { printf 'e2e-env: %s\n' "$*" >&2; }
die() {
  log "error: $*"
  exit 1
}
usage_error() {
  log "error: $*"
  log "run with --help for usage"
  exit 2
}
rand_hex() { od -An -N"$1" -tx1 /dev/urandom | tr -d ' \n'; }
rand_b64() { head -c "$1" /dev/urandom | base64 | tr -d '\n'; }

with_rate_limit=0
worktree=""
cmd=()
while (($#)); do
  case $1 in
    -h | --help)
      usage
      exit 0
      ;;
    --with-rate-limit)
      with_rate_limit=1
      shift
      ;;
    --)
      shift
      cmd=("$@")
      break
      ;;
    -*) usage_error "unknown option: $1" ;;
    *)
      [[ -z $worktree ]] || usage_error "unexpected argument: $1 (put the command after --)"
      worktree=$1
      shift
      ;;
  esac
done
[[ -n $worktree ]] || usage_error "missing <server-worktree>"
((${#cmd[@]})) || cmd=(bun test tests/e2e tests/security)
[[ -f $worktree/src/server/go.mod ]] || usage_error "not a server worktree (no src/server/go.mod): $worktree"
worktree=$(cd -- "$worktree" && pwd -P)

for tool in docker go curl bun od base64; do
  command -v "$tool" >/dev/null || die "required tool not found on PATH: $tool"
done
skip_fixtures=0
[[ ${TS_E2E_SKIP_FIXTURES:-} == 1 ]] && skip_fixtures=1
((skip_fixtures)) || [[ -f $ROOT/$FIXTURE ]] || die "fixture missing: $ROOT/$FIXTURE"

# Set only once this run created (or is creating) the resource, so cleanup touches nothing else.
RUNTIME_DIR=""
CONTAINER=""
SERVER_PID=""
COMMAND_PID=""
LOG_FILE=""
cleaned=0

stop_pid() {
  kill -0 "$1" 2>/dev/null || return 0
  kill -TERM "$1"
  for _ in $(seq 50); do
    kill -0 "$1" 2>/dev/null || break
    sleep 0.2
  done
  kill -KILL "$1" 2>/dev/null
  wait "$1" 2>/dev/null
}

cleanup() {
  local status=$?
  set +e
  trap '' INT TERM # a second Ctrl-C must not abort cleanup
  if ((cleaned)); then exit "$status"; fi
  cleaned=1
  [[ -n $COMMAND_PID ]] && stop_pid "$COMMAND_PID"
  [[ -n $SERVER_PID ]] && stop_pid "$SERVER_PID"
  [[ -n $CONTAINER ]] && docker rm -f -v "$CONTAINER" >/dev/null 2>&1
  [[ -n $RUNTIME_DIR ]] && rm -rf -- "$RUNTIME_DIR"
  [[ -n $LOG_FILE && -f $LOG_FILE ]] && log "server log: $LOG_FILE"
  exit "$status"
}
trap cleanup EXIT
trap 'exit 130' INT
trap 'exit 143' TERM

run_id=$(rand_hex 6)
mkdir -p -- "$ROOT/tmp/runtime" "$ROOT/tmp/logs"
mkdir -- "$ROOT/tmp/runtime/e2e-$run_id" # never reuse an existing dir
RUNTIME_DIR=$ROOT/tmp/runtime/e2e-$run_id
LOG_FILE=$ROOT/tmp/logs/e2e-$run_id-server.log
: >"$LOG_FILE"

log "building server from $worktree/src/server"
(
  cd -- "$worktree/src/server" &&
    GOCACHE=${GOCACHE:-$ROOT/tmp/cache/go-build} \
      GOMODCACHE=${GOMODCACHE:-$ROOT/tmp/cache/go-mod} \
      GOTOOLCHAIN=local GOFLAGS=-modcacherw \
      go build -o "$RUNTIME_DIR/server" ./cmd/server
) || die "go build failed in $worktree/src/server"

pg_password=$(rand_hex 32)
CONTAINER=ts-test-e2e-$run_id
log "starting $PG_IMAGE as $CONTAINER"
# Bare -e reads the value from the environment, keeping the password off argv.
# tmpfs over the image's VOLUME path, so no anonymous volume is created to leak.
POSTGRES_PASSWORD=$pg_password docker run -d --rm --name "$CONTAINER" \
  --tmpfs /var/lib/postgresql \
  -e POSTGRES_PASSWORD -e POSTGRES_USER=ts -e POSTGRES_DB=ts \
  -p 127.0.0.1::5432 "$PG_IMAGE" >/dev/null || die "docker run $PG_IMAGE failed"

pg_port=$(docker port "$CONTAINER" 5432/tcp | sed -n 1p)
pg_port=${pg_port##*:}
[[ $pg_port =~ ^[0-9]+$ ]] || die "could not read the published Postgres port of $CONTAINER"

# Over TCP: the image's init-time server is socket-only, so this waits for the final one.
deadline=$((SECONDS + PG_READY_TIMEOUT))
until docker exec "$CONTAINER" pg_isready -q -h 127.0.0.1 -U ts -d ts; do
  if ((SECONDS >= deadline)); then
    docker logs --tail 50 "$CONTAINER" >&2
    die "Postgres in $CONTAINER not ready after ${PG_READY_TIMEOUT}s"
  fi
  sleep 0.5
done
log "Postgres ready on 127.0.0.1:$pg_port"

# Both listeners open at once so the ports differ.
read -r server_port mock_port < <(bun -e '
  const open = () => Bun.listen({ hostname: "127.0.0.1", port: 0, socket: { data() {} } });
  const a = open(), b = open();
  console.log(a.port, b.port);
  a.stop(true); b.stop(true);
') || true
[[ ${server_port:-} =~ ^[0-9]+$ && ${mock_port:-} =~ ^[0-9]+$ ]] || die "could not find free loopback ports"
base_url=http://127.0.0.1:$server_port

credential_key=$(rand_b64 32)
signing_key=$(rand_b64 32)

dashboard_marker=$(rand_hex 16)
mkdir -- "$RUNTIME_DIR/dashboard"
cat >"$RUNTIME_DIR/dashboard/index.html" <<EOF
<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="ts-e2e-dashboard" content="$dashboard_marker">
<title>e2e dashboard</title>
</head>
<body>synthetic dashboard for e2e tests</body>
</html>
EOF

log "starting server on $base_url (mock upstream port $mock_port)"
(
  while IFS= read -r name; do
    case $name in
      PATH | HOME) ;;
      TS_E2E_*) unset "$name" 2>/dev/null || true ;;
      TS_*) ;;
      *) unset "$name" 2>/dev/null || true ;;
    esac
  done < <(compgen -e)
  export TS_HTTP_ADDR=127.0.0.1:$server_port \
    TS_PUBLIC_URL=$base_url \
    TS_ALLOWED_ORIGINS=$ALLOWED_ORIGIN \
    TS_DATABASE_URL="postgres://ts:$pg_password@127.0.0.1:$pg_port/ts?sslmode=disable" \
    TS_CREDENTIAL_ENCRYPTION_KEY=$credential_key \
    TS_TOKEN_SIGNING_KEY=$signing_key \
    TS_LOG_LEVEL=debug \
    TS_PERSIST_REQUEST_BODIES=false \
    TS_TLS_CERT_FILE= \
    TS_TLS_KEY_FILE= \
    TS_DASHBOARD_DIR=$RUNTIME_DIR/dashboard \
    TS_UPSTREAM_ALLOW_INSECURE_HOSTS=127.0.0.1:$mock_port
  exec "$RUNTIME_DIR/server"
) >>"$LOG_FILE" 2>&1 &
SERVER_PID=$!

server_failed() {
  log "error: $1; last 50 lines of $LOG_FILE:"
  tail -n 50 "$LOG_FILE" >&2
  exit 1
}
deadline=$((SECONDS + SERVER_READY_TIMEOUT))
until [[ $(curl -s -o /dev/null -w '%{http_code}' --max-time 2 "$base_url/healthz") == 200 ]]; do
  kill -0 "$SERVER_PID" 2>/dev/null || server_failed "server exited before /healthz returned 200"
  ((SECONDS < deadline)) || server_failed "/healthz did not return 200 within ${SERVER_READY_TIMEOUT}s"
  sleep 0.2
done
log "server healthy"

if ((skip_fixtures)); then
  log "skipping $FIXTURE (TS_E2E_SKIP_FIXTURES=1)"
elif ! psql_out=$(docker exec -i "$CONTAINER" psql -X -v ON_ERROR_STOP=1 -U ts -d ts <"$ROOT/$FIXTURE" 2>&1); then
  printf -- '--- e2e-env: applying %s failed:\n%s\n' "$FIXTURE" "$psql_out" >>"$LOG_FILE"
  log "psql: $psql_out"
  die "applying $FIXTURE failed; does the server create the schema on start? (TS_E2E_SKIP_FIXTURES=1 skips it)"
else
  log "applied $FIXTURE: $psql_out"
fi

export TS_E2E_BASE_URL=$base_url TS_E2E_ALLOWED_ORIGIN=$ALLOWED_ORIGIN TS_E2E_MOCK_PORT=$mock_port \
  TS_E2E_DASHBOARD_MARKER=$dashboard_marker
cd -- "$ROOT"
log "running in $ROOT: ${cmd[*]}"
# Not foreground: bash defers traps until a foreground child exits, so a hung test would block cleanup.
run_command() {
  local rc=0
  "$@" <&0 &
  COMMAND_PID=$!
  wait "$COMMAND_PID" || rc=$?
  COMMAND_PID=""
  return "$rc"
}
status=0
run_command "${cmd[@]}" || status=$?
log "command exited $status"
if ((with_rate_limit)); then
  log "running in $ROOT: TS_E2E_RATE_LIMIT=1 ${RATE_LIMIT_CMD[*]}"
  rate_limit_status=0
  run_command env TS_E2E_RATE_LIMIT=1 "${RATE_LIMIT_CMD[@]}" || rate_limit_status=$?
  log "rate-limit suite exited $rate_limit_status"
  ((status != 0)) || status=$rate_limit_status
fi
exit "$status"
