#!/usr/bin/env bash
set -euo pipefail
umask 077

SCRIPT_DIR=$(cd -- "$(dirname -- "${BASH_SOURCE[0]}")" && pwd -P)
ROOT=$(cd -- "$SCRIPT_DIR/../.." && pwd -P)
readonly SCRIPT_DIR ROOT
readonly ALLOWED_ORIGIN=http://localhost:5173
readonly PG_IMAGE=postgres:18-alpine@sha256:0115267ab5a509022df9319c77be365cef335adb71556c75f60f5360ee247e71
readonly PG_READY_TIMEOUT=60
readonly SERVER_READY_TIMEOUT=30
readonly FIXTURE=tests/fixtures/rate-card.sql
readonly RATE_LIMIT_CMD=(bun test tests/security/rate-limit.test.ts)
readonly DEFAULT_HEADER_TIMEOUT=5s
readonly DEFAULT_IDLE_TIMEOUT=30s
# Longer than any one test file runs, so only a run that sets it short can reach it.
readonly DEFAULT_MAX_DURATION=15m

usage() {
  cat <<EOF
Usage: tests/scripts/e2e-env.sh [--with-rate-limit] [--no-dashboard | --dashboard-dir <dir> | --dns-stub]
                               [--restart-with-new-key]
                               [--https-public-url | --tls] [--trusted-proxies <list>]
                               <server-worktree> -- <command...>

Builds <server-worktree>/src/server (go build ./cmd/server), starts a throwaway $PG_IMAGE
container and the server on 127.0.0.1, applies $FIXTURE, runs the command, and
always cleans up (server, container, runtime dir), also on failure, Ctrl-C or SIGTERM.

Command and working directory:
  command:  required; runs in $ROOT
            (the repo root that contains this script), e.g.
              tests/scripts/e2e-env.sh <wt> -- bun test ./tests/e2e/auth.test.ts
  one file: the server allows 100 registrations per hour per IP, and every test registers
            fresh users from 127.0.0.1, so one server serves about one test file. The
            command must name exactly one *.test.ts file and no directory, else this exits
            2 before starting anything. To run every file, one server each:
              tests/scripts/gate.sh <server-worktree>

  --with-rate-limit   after the command, run the rate-limit suite on the same server:
                        TS_E2E_RATE_LIMIT=1 ${RATE_LIMIT_CMD[*]}
                      The exit code is the command's if non-zero, else the suite's.
                      Separate-session equivalent:
                        tests/scripts/e2e-env.sh <wt> -- env TS_E2E_RATE_LIMIT=1 ${RATE_LIMIT_CMD[*]}
  --no-dashboard      start the server with TS_DASHBOARD_DIR empty (API only): no synthetic
                      dashboard, TS_E2E_DASHBOARD_MARKER unset, TS_E2E_NO_DASHBOARD=1 exported
  --dashboard-dir <dir>
                      serve <dir> as the dashboard (TS_DASHBOARD_DIR=<dir>) instead of the
                      synthetic one, e.g. a real build in src/dashboard/dist; it must hold an
                      index.html. TS_E2E_DASHBOARD_MARKER and TS_E2E_NO_DASHBOARD are unset
  --dns-stub          DNS-rebinding mode, implies --no-dashboard. Builds both binaries with
                      CGO_ENABLED=0 and runs them in $PG_IMAGE containers on a fresh
                      --internal Docker network (no route out): ts-test-dns-<id> runs
                      tests/scripts/dns-stub.go, ts-test-dns-<id>-server shares its network
                      namespace and resolves only through it; Postgres joins the network.
                      TS_UPSTREAM_ALLOW_INSECURE_HOSTS and TS_UPSTREAM_TEST_BASE_URL are empty, so
                      the mock upstream is not usable: run only tests/security/rebinding.test.ts in
                      this mode.
  --restart-with-new-key
                      run the command twice with TS_E2E_KEY_PHASE=before, then =after. In
                      between, the server is stopped and started again from the same binary on
                      the same database and port with a fresh random credential key; the
                      fixture is not reapplied. The second run is skipped if the first fails.
                      Not with --dns-stub. Run only tests/e2e/credential-key.test.ts this way.
  --https-public-url  set the server's TS_PUBLIC_URL to the base URL with https in place of
                      http, as behind a TLS-terminating proxy; the server still serves plain
                      http and TS_E2E_BASE_URL stays http. TS_E2E_HTTPS_PUBLIC_URL=1 exported
  --tls               serve HTTPS from the server itself: openssl writes a throwaway self-signed
                      EC P-256 certificate for IP 127.0.0.1 and its key to the runtime dir, the
                      server gets them as TS_TLS_CERT_FILE and TS_TLS_KEY_FILE, TS_E2E_BASE_URL
                      is https and TS_E2E_TLS_CA names the certificate. TS_PUBLIC_URL stays
                      http, so HSTS can only come from the TLS listener. Not with --dns-stub or
                      --https-public-url. Run only tests/security/tls.test.ts this way.
  --trusted-proxies <list>
                      start the server with TS_TRUSTED_PROXIES=<list> (IPs or CIDRs,
                      comma-separated) and export it as TS_E2E_TRUSTED_PROXIES; without it the
                      server gets TS_TRUSTED_PROXIES empty, whatever your environment holds

Exported to the command:
  TS_E2E_BASE_URL         http://127.0.0.1:<port> of the server (https:// with --tls,
                          http://<ip>:8080 with --dns-stub)
  TS_E2E_TLS_CA           with --tls, the path of the server's certificate, for a client to
                          trust; else unset
  TS_E2E_ALLOWED_ORIGIN   $ALLOWED_ORIGIN (the server's only CORS origin)
  TS_E2E_DB_CONTAINER     name of the run's Postgres container (ts-test-e2e-<id>), user and
                          database ts, for a test that reads the database via docker exec
  TS_E2E_MOCK_PORT        loopback port the mock upstream must listen on; the server allows
                          plain http to exactly 127.0.0.1:<port>. Use sharedMockUpstream()
                          from tests/mocks/upstream.ts. Unset with --dns-stub.
  TS_E2E_UPSTREAM_TEST_BASE_URL
                          http://127.0.0.1:<mock port>, the server's TS_UPSTREAM_TEST_BASE_URL: every
                          provider without a stored base_url (anthropic, openai, opencode_go, and
                          github_copilot or chatgpt_codex left at their default) is called there
                          instead of its real API. Unset with --dns-stub.
  TS_E2E_DASHBOARD_MARKER random hex in the synthetic dashboard the server serves
                          (TS_DASHBOARD_DIR=<runtime>/dashboard, a single index.html with
                          <meta name="ts-e2e-dashboard" content="<marker>">), so a test can
                          tell the SPA fallback from a JSON 404. Unset with --no-dashboard or
                          --dashboard-dir.
  TS_E2E_NO_DASHBOARD     1 with --no-dashboard or --dns-stub, else unset
  TS_E2E_DNS_STUB_URL     with --dns-stub, http://<ip>:8053 of the stub's stats endpoint
  TS_E2E_UPSTREAM_HEADER_TIMEOUT_S, TS_E2E_UPSTREAM_IDLE_TIMEOUT_S, TS_E2E_UPSTREAM_MAX_DURATION_S
                          the server's TS_UPSTREAM_HEADER_TIMEOUT, TS_UPSTREAM_IDLE_TIMEOUT and
                          TS_UPSTREAM_MAX_DURATION in whole seconds
  TS_E2E_HTTPS_PUBLIC_URL 1 with --https-public-url, else unset
  TS_E2E_TRUSTED_PROXIES  with --trusted-proxies, its <list>; else unset
  TS_E2E_KEY_PHASE        with --restart-with-new-key, before or after; else unset
  TS_E2E_STATE_FILE       with --restart-with-new-key, a path in the runtime dir (not created) for
                          the before run to hand state to the after run; else unset
  TS_E2E_SERVER_LOG       path of the server log below, which the server writes to as it runs
  XDG_DATA_HOME           a path in the runtime dir (not created), so the OpenCode plugin never
                          reads or writes the settings file in your real home

Server environment: only PATH, HOME, the TS_* settings generated here (a fresh random
credential key, loopback ports, debug logging, no TLS unless --tls, the synthetic dashboard unless
--no-dashboard or --dashboard-dir, the mock upstream allowed over plain http and used as the base of
every provider without a stored base_url (TS_UPSTREAM_TEST_BASE_URL) unless --dns-stub,
upstream limits TS_UPSTREAM_HEADER_TIMEOUT=$DEFAULT_HEADER_TIMEOUT, TS_UPSTREAM_IDLE_TIMEOUT=$DEFAULT_IDLE_TIMEOUT and
TS_UPSTREAM_MAX_DURATION=$DEFAULT_MAX_DURATION unless set in your environment) and any other
TS_* variable already in your environment that this script does not set itself, so a
test-only server flag can be added without editing this script.
TS_E2E_* and TS_PERSIST_REQUEST_BODIES are never passed to the server, so request-body
persistence stays at the server's default. With --dns-stub the container gets only the TS_*
variables, plus the environment of the $PG_IMAGE image.
The key and the database password are never printed or written to disk.

Environment knobs:
  TS_E2E_ALLOW_MULTI_FILE=1
                          skip the one-file check, for a deliberate run that stays under
                          the registration limit: several files, or a command that runs
                          no test file
  TS_E2E_SKIP_FIXTURES=1  do not apply $FIXTURE (for a server that does not
                          create the schema on start)
  TS_UPSTREAM_HEADER_TIMEOUT, TS_UPSTREAM_IDLE_TIMEOUT, TS_UPSTREAM_MAX_DURATION
                          override the test defaults above; a Go duration of one
                          positive integer and unit (s, m or h), e.g. 300s
  GOCACHE, GOMODCACHE     default to \$ROOT/tmp/cache/go-build and \$ROOT/tmp/cache/go-mod
  TS_E2E_SERVER_BIN       absolute path of a server binary to run instead of building one
                          from <server-worktree>; must be an executable file; not with
                          --dns-stub, which builds a static one for its container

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
no_dashboard=0
dns_stub=0
new_key=0
https_public_url=0
tls=0
trusted_proxies=""
dashboard_dir=""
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
    --no-dashboard)
      no_dashboard=1
      shift
      ;;
    --dashboard-dir)
      (($# >= 2)) || usage_error "--dashboard-dir needs a <dir>"
      [[ -f $2/index.html ]] || usage_error "--dashboard-dir has no index.html: $2"
      dashboard_dir=$(cd -- "$2" && pwd -P)
      shift 2
      ;;
    --dns-stub)
      dns_stub=1
      no_dashboard=1
      shift
      ;;
    --restart-with-new-key)
      new_key=1
      shift
      ;;
    --https-public-url)
      https_public_url=1
      shift
      ;;
    --tls)
      tls=1
      shift
      ;;
    --trusted-proxies)
      (($# >= 2)) || usage_error "--trusted-proxies needs a <list>"
      [[ $2 =~ ^[0-9A-Fa-f.:/,]+$ ]] || usage_error "--trusted-proxies must be IPs or CIDRs, comma-separated, got '$2'"
      trusted_proxies=$2
      shift 2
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
[[ -z $dashboard_dir ]] || ((!no_dashboard)) || usage_error "--dashboard-dir cannot be combined with --no-dashboard or --dns-stub"
((!(new_key && dns_stub))) || usage_error "--restart-with-new-key cannot be combined with --dns-stub"
((!(tls && dns_stub))) || usage_error "--tls cannot be combined with --dns-stub: the certificate is for 127.0.0.1"
((!(tls && https_public_url))) || usage_error "--tls cannot be combined with --https-public-url: each tests one HSTS trigger alone"
server_bin=""
if [[ -v TS_E2E_SERVER_BIN ]]; then
  server_bin=$TS_E2E_SERVER_BIN
  ((!dns_stub)) || usage_error "TS_E2E_SERVER_BIN cannot be combined with --dns-stub, which builds a static server for its container"
  [[ $server_bin == /* && -f $server_bin && -x $server_bin ]] ||
    usage_error "TS_E2E_SERVER_BIN must be the absolute path of an executable file, got '$server_bin'"
fi

duration_s() { # <Go duration>: a positive integer and one unit, s, m or h
  [[ $1 =~ ^([0-9]{1,6})(s|m|h)$ ]] || return 1
  local n=$((10#${BASH_REMATCH[1]}))
  ((n > 0)) || return 1
  case ${BASH_REMATCH[2]} in
    s) echo "$n" ;;
    m) echo $((n * 60)) ;;
    h) echo $((n * 3600)) ;;
  esac
}
upstream_header_timeout=${TS_UPSTREAM_HEADER_TIMEOUT:-$DEFAULT_HEADER_TIMEOUT}
upstream_idle_timeout=${TS_UPSTREAM_IDLE_TIMEOUT:-$DEFAULT_IDLE_TIMEOUT}
upstream_max_duration=${TS_UPSTREAM_MAX_DURATION:-$DEFAULT_MAX_DURATION}
header_timeout_s=$(duration_s "$upstream_header_timeout") ||
  usage_error "TS_UPSTREAM_HEADER_TIMEOUT must be a positive integer and one unit (s, m, h), got '$upstream_header_timeout'"
idle_timeout_s=$(duration_s "$upstream_idle_timeout") ||
  usage_error "TS_UPSTREAM_IDLE_TIMEOUT must be a positive integer and one unit (s, m, h), got '$upstream_idle_timeout'"
max_duration_s=$(duration_s "$upstream_max_duration") ||
  usage_error "TS_UPSTREAM_MAX_DURATION must be a positive integer and one unit (s, m, h), got '$upstream_max_duration'"
readonly ONE_FILE_HINT="the server allows 100 registrations per hour per IP and every test registers fresh users from 127.0.0.1, so one server serves one test file: pass -- bun test ./tests/<suite>/<file>.test.ts, run every file with tests/scripts/gate.sh <server-worktree>, or set TS_E2E_ALLOW_MULTI_FILE=1"
((${#cmd[@]})) || usage_error "missing -- <command...>; $ONE_FILE_HINT"
if [[ ${TS_E2E_ALLOW_MULTI_FILE:-} != 1 ]]; then
  test_files=0
  for word in "${cmd[@]}"; do
    [[ $word == *.test.ts ]] && test_files=$((test_files + 1))
    [[ $word == /* ]] || word=$ROOT/$word
    [[ -d $word ]] && test_files=2
  done
  ((test_files == 1)) || usage_error "the command must name exactly one *.test.ts file and no directory; $ONE_FILE_HINT"
fi
[[ -f $worktree/src/server/go.mod ]] || usage_error "not a server worktree (no src/server/go.mod): $worktree"
worktree=$(cd -- "$worktree" && pwd -P)

for tool in docker go curl bun od base64; do
  command -v "$tool" >/dev/null || die "required tool not found on PATH: $tool"
done
bun "$SCRIPT_DIR/check-local-packages.ts" || die "refusing to start: the tests would not run against $ROOT/src"
skip_fixtures=0
[[ ${TS_E2E_SKIP_FIXTURES:-} == 1 ]] && skip_fixtures=1
((skip_fixtures)) || [[ -f $ROOT/$FIXTURE ]] || die "fixture missing: $ROOT/$FIXTURE"

# Set only once this run created (or is creating) the resource, so cleanup touches nothing else.
RUNTIME_DIR=""
CONTAINER=""
NETWORK=""
STUB_CONTAINER=""
SERVER_CONTAINER=""
SERVER_PID=""
COMMAND_PID=""
LOG_FILE=""
cleaned=0

stop_pid() {
  kill -0 "$1" 2>/dev/null || return 0
  kill -TERM "$1"
  for _ in $(seq 200); do
    kill -0 "$1" 2>/dev/null || break
    sleep 0.05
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
  [[ -n $SERVER_CONTAINER ]] && docker rm -f -v "$SERVER_CONTAINER" >/dev/null 2>&1
  [[ -n $STUB_CONTAINER ]] && docker logs "$STUB_CONTAINER" >>"$LOG_FILE" 2>&1
  [[ -n $STUB_CONTAINER ]] && docker rm -f -v "$STUB_CONTAINER" >/dev/null 2>&1
  [[ -n $CONTAINER ]] && docker rm -f -v "$CONTAINER" >/dev/null 2>&1
  [[ -n $NETWORK ]] && docker network rm "$NETWORK" >/dev/null 2>&1
  [[ -n $RUNTIME_DIR ]] && rm -rf -- "$RUNTIME_DIR"
  [[ -n $LOG_FILE && -f $LOG_FILE ]] && log "server log: $LOG_FILE"
  exit "$status"
}
trap cleanup EXIT
# Ignore a repeat at once: run inside the EXIT trap, its exit would skip the rest of cleanup.
trap 'trap "" INT TERM; exit 130' INT
trap 'trap "" INT TERM; exit 143' TERM

run_id=$(rand_hex 6)
mkdir -p -- "$ROOT/tmp/runtime" "$ROOT/tmp/logs"
mkdir -- "$ROOT/tmp/runtime/e2e-$run_id" # never reuse an existing dir
RUNTIME_DIR=$ROOT/tmp/runtime/e2e-$run_id
LOG_FILE=$ROOT/tmp/logs/e2e-$run_id-server.log
: >"$LOG_FILE"

go_build() { # <dir> <output> <package>
  (
    cd -- "$1" || exit
    ((!dns_stub)) || export CGO_ENABLED=0
    GOCACHE=${GOCACHE:-$ROOT/tmp/cache/go-build} \
      GOMODCACHE=${GOMODCACHE:-$ROOT/tmp/cache/go-mod} \
      GOTOOLCHAIN=local GOFLAGS=-modcacherw \
      go build -o "$2" "$3"
  )
}
container_ip() {
  docker inspect -f '{{range .NetworkSettings.Networks}}{{.IPAddress}}{{end}}' "$1"
}

if [[ -n $server_bin ]]; then
  log "using the prebuilt server $server_bin"
else
  log "building server from $worktree/src/server"
  go_build "$worktree/src/server" "$RUNTIME_DIR/server" ./cmd/server || die "go build failed in $worktree/src/server"
  server_bin=$RUNTIME_DIR/server
fi
if ((dns_stub)); then
  go_build "$ROOT" "$RUNTIME_DIR/dns-stub" tests/scripts/dns-stub.go || die "go build of the DNS stub failed"
  NETWORK=ts-test-dns-$run_id-net
  docker network create --internal "$NETWORK" >/dev/null || die "docker network create $NETWORK failed"
  pg_publish=(--network "$NETWORK")
else
  pg_publish=(-p 127.0.0.1::5432)
fi

pg_password=$(rand_hex 32)
CONTAINER=ts-test-e2e-$run_id
log "starting $PG_IMAGE as $CONTAINER"
# Bare -e reads the value from the environment, keeping the password off argv.
# tmpfs over the image's VOLUME path, so no anonymous volume is created to leak.
POSTGRES_PASSWORD=$pg_password docker run -d --rm --name "$CONTAINER" \
  --tmpfs /var/lib/postgresql \
  -e POSTGRES_PASSWORD -e POSTGRES_USER=ts -e POSTGRES_DB=ts \
  "${pg_publish[@]}" "$PG_IMAGE" >/dev/null || die "docker run $PG_IMAGE failed"

if ((dns_stub)); then
  pg_addr=$(container_ip "$CONTAINER"):5432
else
  pg_port=$(docker port "$CONTAINER" 5432/tcp | sed -n 1p)
  pg_port=${pg_port##*:}
  [[ $pg_port =~ ^[0-9]+$ ]] || die "could not read the published Postgres port of $CONTAINER"
  pg_addr=127.0.0.1:$pg_port
fi

# Over TCP: the image's init-time server is socket-only, so this waits for the final one.
deadline=$((SECONDS + PG_READY_TIMEOUT))
until docker exec "$CONTAINER" pg_isready -q -h 127.0.0.1 -U ts -d ts; do
  if ((SECONDS >= deadline)); then
    docker logs --tail 50 "$CONTAINER" >&2
    die "Postgres in $CONTAINER not ready after ${PG_READY_TIMEOUT}s"
  fi
  sleep 0.1
done
log "Postgres ready on $pg_addr"

mock_port=""
if ((dns_stub)); then
  STUB_CONTAINER=ts-test-dns-$run_id
  SERVER_CONTAINER=ts-test-dns-$run_id-server
  docker run -d --rm --name "$STUB_CONTAINER" --network "$NETWORK" \
    -v "$RUNTIME_DIR/dns-stub:/dns-stub:ro" --entrypoint /dns-stub "$PG_IMAGE" >/dev/null ||
    die "docker run $STUB_CONTAINER failed"
  stub_ip=$(container_ip "$STUB_CONTAINER")
  [[ $stub_ip =~ ^[0-9.]+$ ]] || die "could not read the IP of $STUB_CONTAINER"
  printf 'nameserver 127.0.0.1\n' >"$RUNTIME_DIR/resolv.conf"
  http_addr=0.0.0.0:8080
  base_url=http://$stub_ip:8080
else
  # Both listeners open at once so the ports differ.
  read -r server_port mock_port < <(bun -e '
    const open = () => Bun.listen({ hostname: "127.0.0.1", port: 0, socket: { data() {} } });
    const a = open(), b = open();
    console.log(a.port, b.port);
    a.stop(true); b.stop(true);
  ') || true
  [[ ${server_port:-} =~ ^[0-9]+$ && ${mock_port:-} =~ ^[0-9]+$ ]] || die "could not find free loopback ports"
  http_addr=127.0.0.1:$server_port
  base_url=http://127.0.0.1:$server_port
fi

credential_key=$(rand_b64 32)
public_url=$base_url
((!https_public_url)) || public_url=https://${base_url#http://}
tls_cert=""
tls_key=""
curl_tls=()
if ((tls)); then
  command -v openssl >/dev/null || die "required tool not found on PATH: openssl"
  tls_cert=$RUNTIME_DIR/tls-cert.pem
  tls_key=$RUNTIME_DIR/tls-key.pem
  openssl req -x509 -newkey ec -pkeyopt ec_paramgen_curve:P-256 -nodes -days 1 \
    -subj /CN=127.0.0.1 -addext subjectAltName=IP:127.0.0.1 \
    -keyout "$tls_key" -out "$tls_cert" 2>>"$LOG_FILE" || die "openssl could not create the TLS certificate"
  base_url=https://${base_url#http://}
  curl_tls=(--cacert "$tls_cert")
fi

dashboard_marker=""
if ((!no_dashboard)) && [[ -z $dashboard_dir ]]; then
  dashboard_marker=$(rand_hex 16)
  dashboard_dir=$RUNTIME_DIR/dashboard
  mkdir -- "$dashboard_dir"
  cat >"$dashboard_dir/index.html" <<EOF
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
fi

server_failed() {
  log "error: $1; last 50 lines of $LOG_FILE:"
  tail -n 50 "$LOG_FILE" >&2
  exit 1
}
start_server() {
  (
    while IFS= read -r name; do
      case $name in
        PATH | HOME) ;;
        DOCKER_*) ((dns_stub)) || unset "$name" 2>/dev/null || true ;;
        TS_E2E_* | TS_PERSIST_REQUEST_BODIES) unset "$name" 2>/dev/null || true ;;
        TS_*) ;;
        *) unset "$name" 2>/dev/null || true ;;
      esac
    done < <(compgen -e)
    export TS_HTTP_ADDR=$http_addr \
      TS_PUBLIC_URL=$public_url \
      TS_ALLOWED_ORIGINS=$ALLOWED_ORIGIN \
      TS_DATABASE_URL="postgres://ts:$pg_password@$pg_addr/ts?sslmode=disable" \
      TS_CREDENTIAL_ENCRYPTION_KEY=$credential_key \
      TS_LOG_LEVEL=debug \
      TS_TLS_CERT_FILE=$tls_cert \
      TS_TLS_KEY_FILE=$tls_key \
      TS_DASHBOARD_DIR=$dashboard_dir \
      TS_UPSTREAM_ALLOW_INSECURE_HOSTS=${mock_port:+127.0.0.1:$mock_port} \
      TS_UPSTREAM_TEST_BASE_URL=${mock_port:+http://127.0.0.1:$mock_port} \
      TS_UPSTREAM_HEADER_TIMEOUT=$upstream_header_timeout \
      TS_UPSTREAM_IDLE_TIMEOUT=$upstream_idle_timeout \
      TS_UPSTREAM_MAX_DURATION=$upstream_max_duration \
      TS_TRUSTED_PROXIES=$trusted_proxies
    if ((dns_stub)); then
      env_args=()
      while IFS= read -r name; do env_args+=(-e "$name"); done < <(compgen -e -X '!TS_*')
      # Bare -e names keep the key and password off argv.
      exec docker run --rm --name "$SERVER_CONTAINER" --network "container:$STUB_CONTAINER" \
        -v "$RUNTIME_DIR/server:/server:ro" -v "$RUNTIME_DIR/resolv.conf:/etc/resolv.conf:ro" \
        "${env_args[@]}" --entrypoint /server "$PG_IMAGE"
    fi
    exec "$server_bin"
  ) >>"$LOG_FILE" 2>&1 &
  SERVER_PID=$!

  local deadline=$((SECONDS + SERVER_READY_TIMEOUT))
  until [[ $(curl -s "${curl_tls[@]}" -o /dev/null -w '%{http_code}' --max-time 2 "$base_url/healthz") == 200 ]]; do
    kill -0 "$SERVER_PID" 2>/dev/null || server_failed "server exited before /healthz returned 200"
    ((SECONDS < deadline)) || server_failed "/healthz did not return 200 within ${SERVER_READY_TIMEOUT}s"
    sleep 0.05
  done
  log "server healthy"
}
log "starting server on $base_url${mock_port:+ (mock upstream port $mock_port)}, upstream header timeout $upstream_header_timeout, idle timeout $upstream_idle_timeout, max duration $upstream_max_duration, trusted proxies '${trusted_proxies}'"
start_server

if ((skip_fixtures)); then
  log "skipping $FIXTURE (TS_E2E_SKIP_FIXTURES=1)"
elif ! psql_out=$(docker exec -i "$CONTAINER" psql -X -v ON_ERROR_STOP=1 -U ts -d ts <"$ROOT/$FIXTURE" 2>&1); then
  printf -- '--- e2e-env: applying %s failed:\n%s\n' "$FIXTURE" "$psql_out" >>"$LOG_FILE"
  log "psql: $psql_out"
  die "applying $FIXTURE failed; does the server create the schema on start? (TS_E2E_SKIP_FIXTURES=1 skips it)"
else
  log "applied $FIXTURE: $psql_out"
fi

unset TS_E2E_MOCK_PORT TS_E2E_UPSTREAM_TEST_BASE_URL TS_E2E_DASHBOARD_MARKER TS_E2E_NO_DASHBOARD TS_E2E_DNS_STUB_URL TS_E2E_KEY_PHASE TS_E2E_STATE_FILE \
  TS_E2E_TRUSTED_PROXIES
[[ -z $trusted_proxies ]] || export TS_E2E_TRUSTED_PROXIES=$trusted_proxies
export TS_E2E_BASE_URL=$base_url TS_E2E_ALLOWED_ORIGIN=$ALLOWED_ORIGIN TS_E2E_DB_CONTAINER=$CONTAINER \
  TS_E2E_SERVER_LOG=$LOG_FILE XDG_DATA_HOME=$RUNTIME_DIR/xdg-data \
  TS_E2E_UPSTREAM_HEADER_TIMEOUT_S=$header_timeout_s TS_E2E_UPSTREAM_IDLE_TIMEOUT_S=$idle_timeout_s \
  TS_E2E_UPSTREAM_MAX_DURATION_S=$max_duration_s
if ((dns_stub)); then
  export TS_E2E_DNS_STUB_URL=http://$stub_ip:8053
else
  export TS_E2E_MOCK_PORT=$mock_port TS_E2E_UPSTREAM_TEST_BASE_URL=http://127.0.0.1:$mock_port
fi
if ((https_public_url)); then export TS_E2E_HTTPS_PUBLIC_URL=1; else unset TS_E2E_HTTPS_PUBLIC_URL; fi
if ((tls)); then export TS_E2E_TLS_CA=$tls_cert; else unset TS_E2E_TLS_CA; fi
if ((no_dashboard)); then
  export TS_E2E_NO_DASHBOARD=1
elif [[ -n $dashboard_marker ]]; then
  export TS_E2E_DASHBOARD_MARKER=$dashboard_marker
fi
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
if ((new_key)); then
  export TS_E2E_STATE_FILE=$RUNTIME_DIR/key-phase-state.json
  run_command env TS_E2E_KEY_PHASE=before "${cmd[@]}" || status=$?
  log "before run exited $status"
  if ((status == 0)); then
    stop_pid "$SERVER_PID" || true
    credential_key=$(rand_b64 32)
    log "restarting the server on the same database and port with a new credential key"
    start_server
    log "running in $ROOT: TS_E2E_KEY_PHASE=after ${cmd[*]}"
    run_command env TS_E2E_KEY_PHASE=after "${cmd[@]}" || status=$?
  fi
else
  run_command "${cmd[@]}" || status=$?
fi
log "command exited $status"
if ((with_rate_limit)); then
  log "running in $ROOT: TS_E2E_RATE_LIMIT=1 ${RATE_LIMIT_CMD[*]}"
  rate_limit_status=0
  run_command env TS_E2E_RATE_LIMIT=1 "${RATE_LIMIT_CMD[@]}" || rate_limit_status=$?
  log "rate-limit suite exited $rate_limit_status"
  ((status != 0)) || status=$rate_limit_status
fi
exit "$status"
