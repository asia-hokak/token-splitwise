#!/usr/bin/env bash
set -euo pipefail
umask 077

SCRIPT_DIR=$(cd -- "$(dirname -- "${BASH_SOURCE[0]}")" && pwd -P)
ROOT=$(cd -- "$SCRIPT_DIR/../.." && pwd -P)
readonly SCRIPT_DIR ROOT
readonly TAG=v2.4.1
# OPENCODE_REF, else this tree's tmp/ref/opencode, else the main worktree's: a git worktree under
# tmp/worktrees/ has no tmp/ref of its own. LOOKED names every path tried, for the skip line.
if [[ -n ${OPENCODE_REF:-} ]]; then
  REF=$OPENCODE_REF
  LOOKED=$REF
else
  REF=$ROOT/tmp/ref/opencode
  LOOKED=$REF
  if [[ ! -e $REF/.git ]] &&
    common=$(git -C "$ROOT" rev-parse --path-format=absolute --git-common-dir 2>/dev/null); then
    main_ref=$(dirname -- "$common")/tmp/ref/opencode
    if [[ $main_ref != "$REF" ]]; then
      LOOKED+=" or $main_ref"
      [[ -e $main_ref/.git ]] && REF=$main_ref
    fi
  fi
fi
readonly REF LOOKED
readonly FIREFOX=${FIREFOX:-/usr/lib/firefox/firefox}

usage() {
  cat <<EOF
Usage: tests/gui-host/run.sh <server-worktree>

Runs the plugin's GUI half inside OpenCode $TAG's own web app, built from the source checkout at
$REF (OPENCODE_REF=<path> to use another; a git worktree without its own tmp/ref uses the main
worktree's), against a real server from
tests/scripts/e2e-env.sh --no-dashboard, and drives it in headless Firefox: /friends from the
palette and from the composer, one Splitwise and one Borrow alert. See tests/gui-host/README.md.

Skips with exit 0 and one "gui-host: SKIP: <reason>" line when the checkout is missing, not at
$TAG, or has no node_modules. Never fetches anything.

FIREFOX=<path> runs that Firefox binary instead of /usr/lib/firefox/firefox.
TS_E2E_SERVER_BIN is passed on to e2e-env.sh, as gate.sh sets it.

Files: logs (serve, vite, a failure screenshot) in \$ROOT/tmp/logs/gui-host-<id>/; the run dir
\$ROOT/tmp/runtime/gui-host-<id>/ (HOME, XDG dirs, TMPDIR, the seed, the socket) is removed at
exit; Vite's dependency cache stays in \$ROOT/tmp/cache/gui-host-vite.
Exit status: 0 pass or skip, 1 a failed check or step or a missing tool, 2 a usage error, 130/143 on INT/TERM.
EOF
}

log() { printf 'gui-host: %s\n' "$*" >&2; }
die() {
  log "error: $*"
  exit 1
}
skip() {
  printf 'gui-host: SKIP: %s\n' "$*"
  exit 0
}
usage_error() {
  log "error: $*"
  log "run with --help for usage"
  exit 2
}

case ${1:-} in
  -h | --help)
    usage
    exit 0
    ;;
  -* | "") usage_error "expected <server-worktree>" ;;
esac
(($# == 1)) || usage_error "expected exactly one argument"
[[ -f $1/src/server/go.mod ]] || usage_error "not a server worktree (no src/server/go.mod): $1"
worktree=$(cd -- "$1" && pwd -P)

[[ -e $REF/.git ]] || skip "no OpenCode checkout at $LOOKED; see tests/gui-host/README.md"
tag=$(git -C "$REF" describe --tags --exact-match 2>/dev/null) || tag=""
[[ $tag == "$TAG" ]] || skip "$REF is at ${tag:-an untagged commit}, not $TAG"
[[ -d $REF/node_modules && -d $REF/packages/app/node_modules ]] ||
  skip "no node_modules in $REF; run bun install --frozen-lockfile there"
log "OpenCode $TAG checkout: $REF"
[[ -x $FIREFOX ]] || die "no executable Firefox at $FIREFOX; set FIREFOX=<path>"
for tool in bun node socat curl unshare ip; do
  command -v "$tool" >/dev/null || die "required tool not found on PATH: $tool"
done

run_id=$(od -An -N6 -tx1 /dev/urandom | tr -d ' \n')
RUN=$ROOT/tmp/runtime/gui-host-$run_id
LOGS=$ROOT/tmp/logs/gui-host-$run_id
mkdir -p -- "$ROOT/tmp/runtime" "$LOGS" "$ROOT/tmp/cache/gui-host-vite"
mkdir -- "$RUN"
E2E_PID=""

cleanup() {
  local status=$?
  set +e
  trap '' INT TERM
  if [[ -n $E2E_PID ]] && kill -0 "$E2E_PID" 2>/dev/null; then
    # e2e-env.sh removes its server and containers on TERM.
    kill -TERM "$E2E_PID"
    timeout 90 tail --pid="$E2E_PID" -f /dev/null
  fi
  rm -rf -- "$RUN"
  log "logs in $LOGS"
  exit "$status"
}
trap cleanup EXIT
trap 'exit 130' INT
trap 'exit 143' TERM

export GUI_HOST_RUN=$RUN GUI_HOST_LOGS=$LOGS GUI_HOST_REF=$REF FIREFOX
# Three users: far below the registration limit the one-file rule protects.
TS_E2E_ALLOW_MULTI_FILE=1 "$ROOT/tests/scripts/e2e-env.sh" --no-dashboard "$worktree" -- "$SCRIPT_DIR/host.sh" &
E2E_PID=$!
status=0
wait "$E2E_PID" || status=$?
E2E_PID=""
exit "$status"
