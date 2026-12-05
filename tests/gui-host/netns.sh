#!/usr/bin/env bash
# Pid 1 of a private network and pid namespace (see host.sh), with no route out: only the
# Token Splitwise server is reachable, through the unix socket. Its exit kills everything here.
set -euo pipefail
trap 'exit 130' INT
trap 'exit 143' TERM

SCRIPT_DIR=$(cd -- "$(dirname -- "${BASH_SOURCE[0]}")" && pwd -P)
readonly SCRIPT_DIR
readonly RUN=$GUI_HOST_RUN LOGS=$GUI_HOST_LOGS REF=$GUI_HOST_REF
readonly SERVE=http://127.0.0.1:4096 APP=http://127.0.0.1:3000

ip link set lo up
(cd -- "$RUN" && exec socat TCP-LISTEN:"$TS_PORT",bind=127.0.0.1,fork,reuseaddr UNIX-CONNECT:ts.sock) &
set -a
# shellcheck source=/dev/null
. "$RUN/seed.env"
set +a
export TOKEN_SPLITWISE_URL=http://127.0.0.1:$TS_PORT
OPENCODE_PASSWORD=$(od -An -N12 -tx1 /dev/urandom | tr -d ' \n')
export OPENCODE_PASSWORD OPENCODE_DISABLE_AUTOUPDATE=1 OPENCODE_DISABLE_MODELS_FETCH=1 OPENCODE_DISABLE_FREE_MODELS=1
mkdir -p -- "$XDG_CONFIG_HOME/opencode"
printf '{"plugins":["file://%s"]}\n' "$GUI_HOST_PLUGIN" >"$XDG_CONFIG_HOME/opencode/opencode.json"

(cd -- "$RUN/project" && exec bun run --cwd "$REF/packages/cli" src/index.ts serve --print-logs \
  --hostname 127.0.0.1 --port 4096 --cors "$APP" >"$LOGS/serve.log" 2>&1) &
(cd -- "$REF/packages/app" && exec node node_modules/.bin/vite --configLoader runner \
  --config "$SCRIPT_DIR/web/vite.config.mts" >"$LOGS/vite.log" 2>&1) &

up() { # <what> <seconds> <url> [curl config on stdin]: waits for HTTP 200
  local what=$1 limit=$2 url=$3 config deadline=$((SECONDS + $2))
  config=$(cat)
  until [[ $(curl -s -o /dev/null -w '%{http_code}' --max-time 2 -K - "$url" <<<"$config") == 200 ]]; do
    ((SECONDS < deadline)) || {
      echo "gui-host: error: $what not up within ${limit}s; see $LOGS" >&2
      exit 1
    }
    sleep 0.5
  done
  echo "gui-host: $what up after ${SECONDS}s" >&2
}
up "opencode serve" 90 "$SERVE/api/plugin" <<<"user = \"opencode:$OPENCODE_PASSWORD\""
up vite 120 "$APP/" </dev/null

# In the background: bash runs the TERM trap only once a foreground child exits.
timeout 300 node "$SCRIPT_DIR/drive.mjs" &
wait $!
