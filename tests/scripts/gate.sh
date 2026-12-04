#!/usr/bin/env bash
set -euo pipefail

SCRIPT_DIR=$(cd -- "$(dirname -- "${BASH_SOURCE[0]}")" && pwd -P)
ROOT=$(cd -- "$SCRIPT_DIR/../.." && pwd -P)
readonly SCRIPT_DIR ROOT
readonly E2E=$SCRIPT_DIR/e2e-env.sh
readonly LIVE_PATTERN='TS_E2E_BASE_URL|from "[^"]*/helpers"'
readonly RUN_TIMEOUT=${GATE_RUN_TIMEOUT:-900}
readonly TRUSTED_PROXIES=127.0.0.1/32
readonly MAX_DURATION_ENV=(TS_UPSTREAM_MAX_DURATION=2s TS_UPSTREAM_HEADER_TIMEOUT=30s TS_UPSTREAM_IDLE_TIMEOUT=30s)
readonly IDLE_TIMEOUT_ENV=(TS_UPSTREAM_IDLE_TIMEOUT=10s)

usage() {
  cat <<EOF
Usage: tests/scripts/gate.sh <server-worktree>
       tests/scripts/gate.sh --list

Release gate: runs every tests/**/*.test.ts, one run per file and mode, from $ROOT.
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

GATE_SHARD=i/N runs only the i-th of every N files of the sorted list, with all of each
file's modes, so every run is in exactly one shard (integers, 1 <= i <= N; a shard with no
files is an error). --list prints the files the gate (or the shard) would run, and exits.

Runs are sequential: at most one harness server and its containers exist at a time, and the
gate stops if a finished run left a container behind. Each run is limited to
GATE_RUN_TIMEOUT seconds (default 900), then sent SIGTERM so e2e-env.sh cleans up; exit 124.

Prints one line per run (verdict, file, mode, counts, exit code, server log or run log) and a
total. A run fails if it exits non-zero, times out, reports a failure, or neither passes nor
fails a test.

The server is built once into \$ROOT/tmp/runtime/gate-<id>/server, removed at exit, and
passed to every run but dns-stub as TS_E2E_SERVER_BIN.

Files: each run's output is kept at \$ROOT/tmp/logs/gate-<id>/<n>.log.
Exit status: 0 if every run passed; 1 otherwise; 2 on a usage error; 130/143 on INT/TERM, which
are passed on to the run in flight and waited for, so e2e-env.sh cleans up first.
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
if [[ -v GATE_SHARD ]]; then
  [[ $GATE_SHARD =~ ^([1-9][0-9]{0,5})/([1-9][0-9]{0,5})$ ]] && ((BASH_REMATCH[1] <= BASH_REMATCH[2])) ||
    usage_error "GATE_SHARD must be i/N with integers 1 <= i <= N, got '$GATE_SHARD'"
  shard=${BASH_REMATCH[1]} shards=${BASH_REMATCH[2]} selected=()
  for ((n = shard - 1; n < ${#files[@]}; n += shards)); do selected+=("${files[n]}"); done
  ((${#selected[@]})) || usage_error "GATE_SHARD=$GATE_SHARD selects none of the ${#files[@]} test files"
  files=("${selected[@]}")
fi
if ((list)); then
  printf '%s\n' "${files[@]}"
  exit 0
fi

if ! bun "$SCRIPT_DIR/check-local-packages.ts"; then
  printf 'gate: error: refusing to start: the tests would not run against %s/src\n' "$ROOT" >&2
  exit 1
fi

unset TS_E2E_BASE_URL TS_E2E_RATE_LIMIT
gate_id=$(od -An -N6 -tx1 /dev/urandom | tr -d ' \n')
LOG_DIR=$ROOT/tmp/logs/gate-$gate_id
BIN_DIR=$ROOT/tmp/runtime/gate-$gate_id
mkdir -p -- "$LOG_DIR" "$BIN_DIR"
trap 'rm -rf -- "$BIN_DIR"' EXIT

runs=0 failed=0 total_pass=0 total_skip=0 total_fail=0 child=

stop() { # <signal> <status>
  trap '' INT TERM
  if [[ -n $child ]]; then
    kill -s "$1" "$child" 2>/dev/null || true
    # A second signal pending from before the trap '' ends wait early; the run must be gone.
    while kill -0 "$child" 2>/dev/null; do wait "$child" || true; done
  fi
  exit "$2"
}
trap 'stop INT 130' INT
trap 'stop TERM 143' TERM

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

run() { # <file> <mode> <command...>
  local file=$1 mode=$2 rc=0 pass skip fail where id verdict=ok
  shift 2
  runs=$((runs + 1))
  local log=$LOG_DIR/$runs.log
  # Backgrounded: bash defers traps while a foreground child runs, so stop() could not forward.
  timeout --foreground -k 60 "$RUN_TIMEOUT" "$@" >"$log" 2>&1 &
  child=$!
  wait "$child" || rc=$?
  child=
  ((rc != 130 && rc != 143)) || exit "$rc"
  id=$(sed -nE 's/^e2e-env: starting .* as ts-test-e2e-([0-9a-f]+)$/\1/p' "$log")
  if [[ -n $id && -n $(docker ps -aq --filter "name=$id") ]]; then
    printf 'gate: error: run %d (%s) left containers named *%s*; stopping\n' "$runs" "$file" "$id" >&2
    exit 1
  fi
  pass=$(count pass "$log") skip=$(count skip "$log") fail=$(count fail "$log")
  where=$(sed -n 's/^e2e-env: server log: //p' "$log" | tail -n 1)
  where=${where:-$log}
  ((rc != 124)) || where="TIMED OUT after ${RUN_TIMEOUT}s; $where"
  if ((rc != 0 || fail != 0 || pass + fail == 0)); then
    verdict=FAIL
    failed=$((failed + 1))
  fi
  total_pass=$((total_pass + pass)) total_skip=$((total_skip + skip)) total_fail=$((total_fail + fail))
  printf '%-4s %-48s %-12s pass=%-3d skip=%-3d fail=%-3d exit=%-3d %s\n' \
    "$verdict" "$file" "$mode" "$pass" "$skip" "$fail" "$rc" "$where"
}

for file in "${files[@]}"; do
  case $file in
    tests/security/rate-limit.test.ts)
      run "$file" rate-limit "$E2E" "$worktree" -- env TS_E2E_RATE_LIMIT=1 bun test "./$file"
      ;;
    tests/security/rebinding.test.ts)
      run "$file" dns-stub env -u TS_E2E_SERVER_BIN "$E2E" --dns-stub "$worktree" -- bun test "./$file"
      ;;
    tests/security/tls.test.ts)
      run "$file" tls "$E2E" --tls "$worktree" -- bun test "./$file"
      ;;
    tests/e2e/max-duration.test.ts)
      run "$file" max-duration env "${MAX_DURATION_ENV[@]}" "$E2E" "$worktree" -- bun test "./$file"
      ;;
    tests/e2e/upstream-errors.test.ts)
      run "$file" idle-timeout env "${IDLE_TIMEOUT_ENV[@]}" "$E2E" "$worktree" -- bun test "./$file"
      ;;
    tests/e2e/credential-key.test.ts)
      run "$file" new-key "$E2E" --restart-with-new-key "$worktree" -- bun test "./$file"
      ;;
    *)
      if ! grep -qE "$LIVE_PATTERN" "$file"; then
        run "$file" offline bun test "./$file"
        continue
      fi
      run "$file" live "$E2E" "$worktree" -- bun test "./$file"
      if [[ $file == tests/security/routing.test.ts ]]; then
        run "$file" no-dashboard "$E2E" --no-dashboard "$worktree" -- bun test "./$file"
      fi
      if [[ $file == tests/security/hsts.test.ts ]]; then
        run "$file" https-public-url "$E2E" --https-public-url "$worktree" -- bun test "./$file"
      fi
      if [[ $file == tests/security/trusted-proxies.test.ts ]]; then
        run "$file" trusted-proxies "$E2E" --trusted-proxies "$TRUSTED_PROXIES" "$worktree" -- bun test "./$file"
      fi
      ;;
  esac
done

((runs)) || failed=1
printf 'total: %d runs, %d failed; pass=%d skip=%d fail=%d; %ds; logs in %s\n' \
  "$runs" "$failed" "$total_pass" "$total_skip" "$total_fail" "$SECONDS" "$LOG_DIR"
((failed == 0))
