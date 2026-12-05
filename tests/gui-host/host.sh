#!/usr/bin/env bash
# Run by tests/gui-host/run.sh under e2e-env.sh: seeds the server, exposes only it to a private
# network namespace through a 0600 unix socket, runs netns.sh there, then checks the server.
set -euo pipefail
umask 077

SCRIPT_DIR=$(cd -- "$(dirname -- "${BASH_SOURCE[0]}")" && pwd -P)
ROOT=$(cd -- "$SCRIPT_DIR/../.." && pwd -P)
readonly SCRIPT_DIR ROOT
: "${GUI_HOST_RUN:?run tests/gui-host/run.sh}" "${TS_E2E_BASE_URL:?}"
readonly RUN=$GUI_HOST_RUN
readonly NETNS_TIMEOUT=600
port=${TS_E2E_BASE_URL##*:}
FWD_PID="" NS_PID=""

cleanup() {
  local status=$?
  set +e
  trap '' INT TERM
  # unshare passes TERM to netns.sh, pid 1 of its namespace; when it exits, the kernel kills the rest.
  [[ -n $NS_PID ]] && kill -TERM "$NS_PID" 2>/dev/null && timeout 10 tail --pid="$NS_PID" -f /dev/null
  [[ -n $FWD_PID ]] && kill "$FWD_PID" 2>/dev/null
  rm -f -- "$RUN/ts.sock" "$RUN/seed.env" "$RUN/seed.json"
  exit "$status"
}
trap cleanup EXIT
trap 'exit 130' INT
trap 'exit 143' TERM

timeout 60 bun "$SCRIPT_DIR/seed.ts" seed "$RUN"
# Relative: a unix socket path is limited to 108 bytes.
(cd -- "$RUN" && exec socat UNIX-LISTEN:ts.sock,fork,mode=600 TCP:127.0.0.1:"$port") &
FWD_PID=$!

mkdir -p -- "$RUN"/{home,config,data,state,cache,runtime,tmp,project}
nspath=$(dirname -- "$(command -v bun)"):$(dirname -- "$(command -v node)"):/usr/bin:/bin:/usr/sbin:/sbin
timeout -k 10 "$NETNS_TIMEOUT" unshare --map-root-user --net --pid --fork --kill-child \
  env -i PATH="$nspath" LANG=C.UTF-8 HOME="$RUN/home" TMPDIR="$RUN/tmp" \
  XDG_CONFIG_HOME="$RUN/config" XDG_DATA_HOME="$RUN/data" XDG_STATE_HOME="$RUN/state" \
  XDG_CACHE_HOME="$RUN/cache" XDG_RUNTIME_DIR="$RUN/runtime" \
  GUI_HOST_RUN="$RUN" GUI_HOST_LOGS="$GUI_HOST_LOGS" GUI_HOST_REF="$GUI_HOST_REF" FIREFOX="$FIREFOX" \
  GUI_HOST_VITE_CACHE="$ROOT/tmp/cache/gui-host-vite" GUI_HOST_PLUGIN="$ROOT/src/opencode-plugin" TS_PORT="$port" \
  bash "$SCRIPT_DIR/netns.sh" &
NS_PID=$!
status=0
wait "$NS_PID" || status=$?
NS_PID=""
timeout 60 bun "$SCRIPT_DIR/seed.ts" check "$RUN" || status=1
exit "$status"
