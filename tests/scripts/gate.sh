#!/usr/bin/env bash
set -euo pipefail

SCRIPT_DIR=$(cd -- "$(dirname -- "${BASH_SOURCE[0]}")" && pwd -P)
ROOT=$(cd -- "$SCRIPT_DIR/../.." && pwd -P)
readonly SCRIPT_DIR ROOT
readonly E2E=$SCRIPT_DIR/e2e-env.sh
readonly CSP_SMOKE=tests/scripts/dashboard-csp-smoke.sh
readonly GUI_HOST=tests/gui-host/run.sh
readonly LIVE_PATTERN='TS_E2E_BASE_URL|from "[^"]*/helpers"'
readonly RUN_TIMEOUT=${GATE_RUN_TIMEOUT:-900}
readonly TRUSTED_PROXIES=127.0.0.1/32
readonly MAX_DURATION_ENV=(TS_UPSTREAM_MAX_DURATION=2s TS_UPSTREAM_HEADER_TIMEOUT=30s TS_UPSTREAM_IDLE_TIMEOUT=30s)
readonly IDLE_TIMEOUT_ENV=(TS_UPSTREAM_IDLE_TIMEOUT=10s)

usage() {
  cat <<EOF
Usage: tests/scripts/gate.sh <server-worktree>
       tests/scripts/gate.sh --list

Release gate: first checks, as CI does, that src/sdk's generated schema matches the contract
(bun run --cwd src/sdk check:generated; in shard 1 only when sharded), then runs every
tests/**/*.test.ts, one run per file and mode, from $ROOT.
  offline       a file that neither mentions TS_E2E_BASE_URL nor imports a */helpers module:
                bun test ./<file>, no server
  live          every other file: e2e-env.sh <server-worktree> -- bun test ./<file>, a fresh
                server per file, so the server's per-IP registration limit is never reached
  no-dashboard  tests/security/routing.test.ts again, with e2e-env.sh --no-dashboard
  https-public-url
                tests/security/hsts.test.ts again, with e2e-env.sh --https-public-url
  rate-limit    tests/security/rate-limit.test.ts only this way: TS_E2E_RATE_LIMIT=1, the
                separate-session form of e2e-env.sh --with-rate-limit
  dns-stub      tests/security/rebinding.test.ts only this way: e2e-env.sh --dns-stub
  tls           tests/security/tls.test.ts only this way: e2e-env.sh --tls
  max-duration  tests/e2e/max-duration.test.ts only this way, with these in the environment:
                ${MAX_DURATION_ENV[*]}
  idle-timeout  tests/e2e/upstream-errors.test.ts only this way, with ${IDLE_TIMEOUT_ENV[*]} in the
                environment: its stall test waits out the idle timeout, which stays above the
                header timeout
  trusted-proxies
                tests/security/trusted-proxies.test.ts again after its live run, with
                e2e-env.sh --trusted-proxies $TRUSTED_PROXIES
  new-key       tests/e2e/credential-key.test.ts only this way: e2e-env.sh --restart-with-new-key;
                its counts add up the before and after runs
  dashboard-csp opt-in, only with GATE_DASHBOARD_CSP=1: $CSP_SMOKE <server-worktree>,
                which builds the real dashboard and loads it in headless Firefox under the
                server's CSP; counted as one test, passed if it exits 0
  gui-host      opt-in, only with GATE_GUI_HOST=1: $GUI_HOST <server-worktree>, which
                runs the plugin's GUI in OpenCode's own web app in headless Firefox; counted
                as one test, passed if it exits 0, skipped if it prints "gui-host: SKIP"
                (no OpenCode checkout at the pinned tag; see tests/gui-host/README.md)

GATE_SHARD=i/N runs only the i-th of every N files of the sorted list, with all of each
file's modes, so every run is in exactly one shard (integers, 1 <= i <= N; a shard with no
files is an error). --list prints the files the gate (or the shard) would run, and exits;
with GATE_DASHBOARD_CSP=1 or GATE_GUI_HOST=1 the sorted list ends with $CSP_SMOKE or
$GUI_HOST.

GATE_JOBS=n (default 2) runs up to n runs at once, each with its own server and containers;
GATE_JOBS=1 runs them one at a time. The gate stops if a finished run left a container
behind. Each run is limited to GATE_RUN_TIMEOUT seconds (default 900), then sent SIGTERM so
e2e-env.sh cleans up; exit 124.

Prints one line per run, in run order (verdict, file, mode, counts, exit code, server log or
run log), and a total. A run fails if it exits non-zero, times out, reports a failure, or
neither passes nor fails a test (a gui-host run that skipped does not fail).

The server is built once into \$ROOT/tmp/runtime/gate-<id>/server, removed at exit, and
passed to every run but dns-stub as TS_E2E_SERVER_BIN.

Files: each run's output is kept at \$ROOT/tmp/logs/gate-<id>/<n>.log.
Exit status: 0 if every run passed; 1 otherwise; 2 on a usage error; 130/143 on INT/TERM, which
are passed on to the runs in flight and waited for, so e2e-env.sh cleans up first.
EOF
}

usage_error() {
  printf 'gate: error: %s\nrun with --help for usage\n' "$1" >&2
  exit 2
}

list=0
case ${1:-} in
  -h | --help)
    usage
    exit 0
    ;;
  --list) list=1 ;;
  -* | "") usage_error "expected <server-worktree>" ;;
esac
(($# == 1)) || usage_error "expected exactly one argument"
if ((!list)); then
  [[ -f $1/src/server/go.mod ]] || usage_error "not a server worktree (no src/server/go.mod): $1"
  worktree=$(cd -- "$1" && pwd -P)
fi

cd -- "$ROOT"
shopt -s globstar nullglob
files=(tests/**/*.test.ts)
case ${GATE_DASHBOARD_CSP:-0} in
  0) ;;
  1) files+=("$CSP_SMOKE") ;;
  *) usage_error "GATE_DASHBOARD_CSP must be 0 or 1, got '$GATE_DASHBOARD_CSP'" ;;
esac
case ${GATE_GUI_HOST:-0} in
  0) ;;
  1) files+=("$GUI_HOST") ;;
  *) usage_error "GATE_GUI_HOST must be 0 or 1, got '$GATE_GUI_HOST'" ;;
esac
shard=1
if [[ -v GATE_SHARD ]]; then
  [[ $GATE_SHARD =~ ^([1-9][0-9]{0,5})/([1-9][0-9]{0,5})$ ]] && ((BASH_REMATCH[1] <= BASH_REMATCH[2])) ||
    usage_error "GATE_SHARD must be i/N with integers 1 <= i <= N, got '$GATE_SHARD'"
  shard=${BASH_REMATCH[1]} shards=${BASH_REMATCH[2]} selected=()
  for ((n = shard - 1; n < ${#files[@]}; n += shards)); do selected+=("${files[n]}"); done
  ((${#selected[@]})) || usage_error "GATE_SHARD=$GATE_SHARD selects none of the ${#files[@]} test files"
  files=("${selected[@]}")
fi
max_jobs=${GATE_JOBS:-2}
[[ $max_jobs =~ ^[1-9][0-9]{0,2}$ ]] || usage_error "GATE_JOBS must be a positive integer, got '$max_jobs'"
if ((list)); then
  printf '%s\n' "${files[@]}"
  exit 0
fi

if ! bun "$SCRIPT_DIR/check-local-packages.ts"; then
  printf 'gate: error: refusing to start: the tests would not run against %s/src\n' "$ROOT" >&2
  exit 1
fi
# Shard 1 only, so it runs once per sharded gate; stdout stays one line per run.
if ((shard == 1)) && ! bun run --cwd src/sdk check:generated >&2; then
  printf 'gate: error: the generated SDK check failed; see above\n' >&2
  exit 1
fi

unset TS_E2E_BASE_URL TS_E2E_RATE_LIMIT
gate_id=$(od -An -N6 -tx1 /dev/urandom | tr -d ' \n')
LOG_DIR=$ROOT/tmp/logs/gate-$gate_id
BIN_DIR=$ROOT/tmp/runtime/gate-$gate_id
mkdir -p -- "$LOG_DIR" "$BIN_DIR"
trap 'rm -rf -- "$BIN_DIR"' EXIT

failed=0 total_pass=0 total_skip=0 total_fail=0
declare -A run_of=()

halt() { # <signal> <status>: passes the signal on to every run in flight, waits for them, exits
  trap '' INT TERM
  local pid
  for pid in "${!run_of[@]}"; do kill -s "$1" "$pid" 2>/dev/null || true; done
  for pid in "${!run_of[@]}"; do
    # A second signal pending from before the trap '' ends wait early; the run must be gone.
    while kill -0 "$pid" 2>/dev/null; do wait "$pid" || true; done
  done
  exit "$2"
}
trap 'halt INT 130' INT
trap 'halt TERM 143' TERM

if ! (
  cd -- "$worktree/src/server" &&
    GOCACHE=${GOCACHE:-$ROOT/tmp/cache/go-build} GOMODCACHE=${GOMODCACHE:-$ROOT/tmp/cache/go-mod} \
      GOTOOLCHAIN=local GOFLAGS=-modcacherw go build -o "$BIN_DIR/server" ./cmd/server
); then
  printf 'gate: error: go build failed in %s/src/server\n' "$worktree" >&2
  exit 1
fi
export TS_E2E_SERVER_BIN=$BIN_DIR/server

count() { # <pass|skip|fail> <log>: the sum of bun's summary lines of that kind
  sed -nE "s/^ *([0-9]+) $1\$/\\1/p" "$2" | awk '{ n += $1 } END { print n + 0 }'
}

modes() { # <file>: the modes the gate runs it in, one per line, in order
  case $1 in
    tests/security/rate-limit.test.ts) echo rate-limit ;;
    tests/security/rebinding.test.ts) echo dns-stub ;;
    tests/security/tls.test.ts) echo tls ;;
    tests/e2e/max-duration.test.ts) echo max-duration ;;
    tests/e2e/upstream-errors.test.ts) echo idle-timeout ;;
    tests/e2e/credential-key.test.ts) echo new-key ;;
    "$CSP_SMOKE") echo dashboard-csp ;;
    "$GUI_HOST") echo gui-host ;;
    *)
      if ! grep -qE "$LIVE_PATTERN" "$1"; then
        echo offline
        return
      fi
      echo live
      case $1 in
        tests/security/routing.test.ts) echo no-dashboard ;;
        tests/security/hsts.test.ts) echo https-public-url ;;
        tests/security/trusted-proxies.test.ts) echo trusted-proxies ;;
      esac
      ;;
  esac
}

command_of() { # <file> <mode>: sets cmd to the run's command
  local bun_test=(bun test "./$1")
  case $2 in
    offline) cmd=("${bun_test[@]}") ;;
    live) cmd=("$E2E" "$worktree" -- "${bun_test[@]}") ;;
    rate-limit) cmd=("$E2E" "$worktree" -- env TS_E2E_RATE_LIMIT=1 "${bun_test[@]}") ;;
    dns-stub) cmd=(env -u TS_E2E_SERVER_BIN "$E2E" --dns-stub "$worktree" -- "${bun_test[@]}") ;;
    tls) cmd=("$E2E" --tls "$worktree" -- "${bun_test[@]}") ;;
    max-duration) cmd=(env "${MAX_DURATION_ENV[@]}" "$E2E" "$worktree" -- "${bun_test[@]}") ;;
    idle-timeout) cmd=(env "${IDLE_TIMEOUT_ENV[@]}" "$E2E" "$worktree" -- "${bun_test[@]}") ;;
    new-key) cmd=("$E2E" --restart-with-new-key "$worktree" -- "${bun_test[@]}") ;;
    no-dashboard) cmd=("$E2E" --no-dashboard "$worktree" -- "${bun_test[@]}") ;;
    https-public-url) cmd=("$E2E" --https-public-url "$worktree" -- "${bun_test[@]}") ;;
    trusted-proxies) cmd=("$E2E" --trusted-proxies "$TRUSTED_PROXIES" "$worktree" -- "${bun_test[@]}") ;;
    dashboard-csp | gui-host) cmd=("./$1" "$worktree") ;;
  esac
}

start() { # <n>: starts run n (from 0) in the background
  local cmd
  command_of "${run_file[$1]}" "${run_mode[$1]}"
  # Backgrounded: bash defers traps while a foreground child runs, so halt() could not forward.
  timeout --foreground -k 60 "$RUN_TIMEOUT" "${cmd[@]}" >"$LOG_DIR/$(($1 + 1)).log" 2>&1 &
  run_of[$!]=$1
}

finish() { # <n> <exit code>: checks the finished run n and records its line
  local n=$1 rc=$2 file=${run_file[$1]} log=$LOG_DIR/$(($1 + 1)).log pass skip fail where id verdict=ok skipped=0
  ((rc != 130 && rc != 143)) || halt TERM "$rc"
  id=$(sed -nE 's/^e2e-env: starting .* as ts-test-e2e-([0-9a-f]+)$/\1/p' "$log")
  if [[ -n $id && -n $(docker ps -aq --filter "name=$id") ]]; then
    printf 'gate: error: run %d (%s) left containers named *%s*; stopping\n' $((n + 1)) "$file" "$id" >&2
    halt TERM 1
  fi
  case ${run_mode[n]} in
    dashboard-csp) pass=$((rc == 0)) skip=0 fail=$((rc != 0)) ;;
    gui-host)
      grep -q '^gui-host: SKIP: ' "$log" && skipped=1
      pass=$((rc == 0 && !skipped)) skip=$skipped fail=$((rc != 0))
      ;;
    *) pass=$(count pass "$log") skip=$(count skip "$log") fail=$(count fail "$log") ;;
  esac
  where=$(sed -n 's/^e2e-env: server log: //p' "$log" | tail -n 1)
  where=${where:-$log}
  ((rc != 124)) || where="TIMED OUT after ${RUN_TIMEOUT}s; $where"
  if ((rc != 0 || fail != 0 || (pass + fail == 0 && !skipped))); then
    verdict=FAIL
    failed=$((failed + 1))
  fi
  total_pass=$((total_pass + pass)) total_skip=$((total_skip + skip)) total_fail=$((total_fail + fail))
  line[n]=$(printf '%-4s %-48s %-12s pass=%-3d skip=%-3d fail=%-3d exit=%-3d %s' \
    "$verdict" "$file" "${run_mode[n]}" "$pass" "$skip" "$fail" "$rc" "$where")
}

run_file=() run_mode=() line=()
for file in "${files[@]}"; do
  while IFS= read -r mode; do run_file+=("$file") run_mode+=("$mode"); done < <(modes "$file")
done
runs=${#run_file[@]}

next=0 printed=0
while ((printed < runs)); do
  while ((next < runs && ${#run_of[@]} < max_jobs)); do
    start "$next"
    next=$((next + 1))
  done
  rc=0
  wait -n -p pid || rc=$?
  n=${run_of[$pid]}
  unset "run_of[$pid]"
  finish "$n" "$rc"
  while [[ -n ${line[printed]:-} ]]; do
    printf '%s\n' "${line[printed]}"
    printed=$((printed + 1))
  done
done

((runs)) || failed=1
printf 'total: %d runs, %d failed; pass=%d skip=%d fail=%d; %ds; logs in %s\n' \
  "$runs" "$failed" "$total_pass" "$total_skip" "$total_fail" "$SECONDS" "$LOG_DIR"
((failed == 0))
