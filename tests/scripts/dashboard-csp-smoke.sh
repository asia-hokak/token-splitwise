#!/usr/bin/env bash
set -euo pipefail
umask 077

SCRIPT_DIR=$(cd -- "$(dirname -- "${BASH_SOURCE[0]}")" && pwd -P)
ROOT=$(cd -- "$SCRIPT_DIR/../.." && pwd -P)
readonly SCRIPT_DIR ROOT
readonly FIREFOX=${FIREFOX:-/usr/bin/firefox}
readonly FIREFOX_READY_TIMEOUT=60
readonly DRIVER=tests/scripts/dashboard-csp-smoke.ts

usage() {
  cat <<EOF
Usage: tests/scripts/dashboard-csp-smoke.sh [--dist <dir>] <server-worktree>

Loads the real dashboard in headless Firefox under the server's real Content-Security-Policy
and fails on any CSP violation, console error or request to a non-loopback host.

Builds <server-worktree>/src/dashboard as deploy/Dockerfile does, with Vite forced onto Bun
(bun --bun run --cwd src/dashboard build), unless --dist names an already built one, starts
$FIREFOX headless with a fresh profile, then runs
  tests/scripts/e2e-env.sh --dashboard-dir <dist> <server-worktree> -- bun $DRIVER
which drives Firefox over WebDriver BiDi: sign-in, every main route, one dialog, one toast,
the skip link on the first Tab.
The routes and steps are listed at the top of $DRIVER.

Firefox runs with HOME, TMPDIR and every XDG_* directory inside the run's runtime dir, prefs
that turn off its background traffic, and every non-loopback request sent to a dead proxy
(127.0.0.1:9).

  --dist <dir>   serve this built dashboard instead of building one; must hold an index.html

FIREFOX=<path> runs that Firefox binary instead of /usr/bin/firefox.
TS_E2E_SERVER_BIN is passed on to e2e-env.sh, as gate.sh sets it.

Files: Firefox's output is kept at \$ROOT/tmp/logs/csp-<id>-firefox.log; the runtime dir
\$ROOT/tmp/runtime/csp-<id>/ (profile, home) is removed at exit.
Exit status: the driver's (0 pass, 1 a violation or a failed step); 1 if setup fails; 2 on a
usage error; 130/143 on INT/TERM.
EOF
}

log() { printf 'csp-smoke: %s\n' "$*" >&2; }
die() {
  log "error: $*"
  exit 1
}
usage_error() {
  log "error: $*"
  log "run with --help for usage"
  exit 2
}

dist=""
worktree=""
while (($#)); do
  case $1 in
    -h | --help)
      usage
      exit 0
      ;;
    --dist)
      (($# >= 2)) || usage_error "--dist needs a <dir>"
      [[ -f $2/index.html ]] || usage_error "--dist has no index.html: $2"
      dist=$(cd -- "$2" && pwd -P)
      shift 2
      ;;
    -*) usage_error "unknown option: $1" ;;
    *)
      [[ -z $worktree ]] || usage_error "unexpected argument: $1"
      worktree=$1
      shift
      ;;
  esac
done
[[ -n $worktree ]] || usage_error "missing <server-worktree>"
[[ -f $worktree/src/server/go.mod ]] || usage_error "not a server worktree (no src/server/go.mod): $worktree"
worktree=$(cd -- "$worktree" && pwd -P)
[[ -f $FIREFOX && -x $FIREFOX ]] || die "no executable Firefox at $FIREFOX; set FIREFOX=<path>"
for tool in bun curl od; do
  command -v "$tool" >/dev/null || die "required tool not found on PATH: $tool"
done

RUNTIME_DIR=""
FIREFOX_PID=""
E2E_PID=""
cleaned=0

stop_pid() { # <pid> <seconds>: TERM, then KILL after the grace period
  kill -0 "$1" 2>/dev/null || return 0
  kill -TERM "$1"
  for _ in $(seq $(($2 * 20))); do
    kill -0 "$1" 2>/dev/null || break
    sleep 0.05
  done
  kill -KILL "$1" 2>/dev/null
  wait "$1" 2>/dev/null
}

cleanup() {
  local status=$?
  set +e
  trap '' INT TERM
  if ((cleaned)); then exit "$status"; fi
  cleaned=1
  # e2e-env.sh removes its server and containers on TERM; give it the time it needs.
  [[ -n $E2E_PID ]] && stop_pid "$E2E_PID" 60
  [[ -n $FIREFOX_PID ]] && stop_pid "$FIREFOX_PID" 10
  [[ -n $RUNTIME_DIR ]] && rm -rf -- "$RUNTIME_DIR"
  exit "$status"
}
trap cleanup EXIT
trap 'trap "" INT TERM; exit 130' INT
trap 'trap "" INT TERM; exit 143' TERM

run_id=$(od -An -N6 -tx1 /dev/urandom | tr -d ' \n')
mkdir -p -- "$ROOT/tmp/runtime" "$ROOT/tmp/logs"
mkdir -- "$ROOT/tmp/runtime/csp-$run_id"
RUNTIME_DIR=$ROOT/tmp/runtime/csp-$run_id
FIREFOX_LOG=$ROOT/tmp/logs/csp-$run_id-firefox.log

if [[ -z $dist ]]; then
  log "building the dashboard in $worktree/src/dashboard"
  build_start=$SECONDS
  # deploy/Dockerfile's command, so the smoke loads the bytes the image ships.
  bun --bun run --cwd "$worktree/src/dashboard" build >&2 || die "dashboard build failed"
  dist=$worktree/src/dashboard/dist
  log "build took $((SECONDS - build_start))s"
fi
[[ -f $dist/index.html ]] || die "no index.html in $dist"

profile=$RUNTIME_DIR/profile
home=$RUNTIME_DIR/home
mkdir -p -- "$profile" "$home"/{config,cache,data,state,runtime,tmp}
# With allow_bypass or failover_direct on, some of Firefox's own background requests skip, or
# fall back from, the dead proxy and go out directly. With notify.changed on, a host link change
# (any container starting) can make Firefox drop the idle /api/events stream.
cat >"$profile/user.js" <<'EOF'
user_pref("network.proxy.type", 1);
user_pref("network.proxy.share_proxy_settings", true);
user_pref("network.proxy.http", "127.0.0.1");
user_pref("network.proxy.http_port", 9);
user_pref("network.proxy.ssl", "127.0.0.1");
user_pref("network.proxy.ssl_port", 9);
user_pref("network.proxy.socks", "127.0.0.1");
user_pref("network.proxy.socks_port", 9);
user_pref("network.proxy.socks_remote_dns", true);
user_pref("network.proxy.no_proxies_on", "localhost, 127.0.0.1");
user_pref("network.proxy.allow_hijacking_localhost", false);
user_pref("network.proxy.allow_bypass", false);
user_pref("network.proxy.failover_direct", false);
user_pref("network.trr.mode", 5);
user_pref("network.dns.disablePrefetch", true);
user_pref("network.prefetch-next", false);
user_pref("network.predictor.enabled", false);
user_pref("network.http.speculative-parallel-limit", 0);
user_pref("browser.urlbar.speculativeConnect.enabled", false);
user_pref("browser.places.speculativeConnect.enabled", false);
user_pref("network.notify.changed", false);
user_pref("network.captive-portal-service.enabled", false);
user_pref("network.connectivity-service.enabled", false);
user_pref("captivedetect.canonicalURL", "");
user_pref("app.update.disabledForTesting", true);
user_pref("app.update.auto", false);
user_pref("app.update.checkInstallTime", false);
user_pref("app.normandy.enabled", false);
user_pref("app.normandy.api_url", "");
user_pref("app.shield.optoutstudies.enabled", false);
user_pref("messaging-system.rsexperimentloader.enabled", false);
user_pref("services.settings.server", "data:,#remote-settings-dummy/v1");
user_pref("datareporting.policy.dataSubmissionEnabled", false);
user_pref("datareporting.healthreport.uploadEnabled", false);
user_pref("toolkit.telemetry.enabled", false);
user_pref("toolkit.telemetry.unified", false);
user_pref("toolkit.telemetry.archive.enabled", false);
user_pref("toolkit.telemetry.server", "");
user_pref("browser.ping-centre.telemetry", false);
user_pref("browser.safebrowsing.malware.enabled", false);
user_pref("browser.safebrowsing.phishing.enabled", false);
user_pref("browser.safebrowsing.downloads.enabled", false);
user_pref("browser.safebrowsing.downloads.remote.enabled", false);
user_pref("browser.safebrowsing.blockedURIs.enabled", false);
user_pref("browser.safebrowsing.provider.google.updateURL", "");
user_pref("browser.safebrowsing.provider.google4.updateURL", "");
user_pref("browser.safebrowsing.provider.mozilla.updateURL", "");
user_pref("extensions.update.enabled", false);
user_pref("extensions.systemAddon.update.enabled", false);
user_pref("extensions.getAddons.cache.enabled", false);
user_pref("extensions.blocklist.enabled", false);
user_pref("media.gmp-manager.url", "");
user_pref("media.gmp-provider.enabled", false);
user_pref("media.gmp-gmpopenh264.enabled", false);
user_pref("media.gmp-widevinecdm.enabled", false);
user_pref("dom.push.enabled", false);
user_pref("dom.push.connection.enabled", false);
user_pref("dom.push.serverURL", "");
user_pref("browser.region.network.url", "");
user_pref("browser.region.update.enabled", false);
user_pref("browser.search.update", false);
user_pref("geo.enabled", false);
user_pref("geo.provider.network.url", "");
user_pref("security.OCSP.enabled", 0);
user_pref("security.remote_settings.crlite_filters.enabled", false);
user_pref("security.remote_settings.intermediates.enabled", false);
user_pref("browser.translations.enable", false);
user_pref("browser.ml.enable", false);
user_pref("identity.fxaccounts.enabled", false);
user_pref("browser.newtabpage.enabled", false);
user_pref("browser.startup.page", 0);
user_pref("browser.startup.homepage_override.mstone", "ignore");
user_pref("browser.shell.checkDefaultBrowser", false);
EOF

bidi_port=$(bun -e '
  const s = Bun.listen({ hostname: "127.0.0.1", port: 0, socket: { data() {} } });
  console.log(s.port);
  s.stop(true);
')
[[ $bidi_port =~ ^[0-9]+$ ]] || die "could not find a free loopback port"

# env -i: nothing of the caller's session (display, D-Bus, real HOME) reaches Firefox.
env -i PATH=/usr/bin:/bin HOME="$home" TMPDIR="$home/tmp" MOZ_HEADLESS=1 \
  XDG_CONFIG_HOME="$home/config" XDG_CACHE_HOME="$home/cache" XDG_DATA_HOME="$home/data" \
  XDG_STATE_HOME="$home/state" XDG_RUNTIME_DIR="$home/runtime" \
  "$FIREFOX" -headless -no-remote -new-instance -profile "$profile" \
  --remote-debugging-port "$bidi_port" about:blank >"$FIREFOX_LOG" 2>&1 &
FIREFOX_PID=$!
log "firefox pid $FIREFOX_PID, BiDi on 127.0.0.1:$bidi_port, log $FIREFOX_LOG"

browser_start=$SECONDS
deadline=$((SECONDS + FIREFOX_READY_TIMEOUT))
until curl -s -o /dev/null --max-time 1 "http://127.0.0.1:$bidi_port/"; do
  kill -0 "$FIREFOX_PID" 2>/dev/null || die "Firefox exited before BiDi was up; see $FIREFOX_LOG"
  ((SECONDS < deadline)) || die "Firefox BiDi not up within ${FIREFOX_READY_TIMEOUT}s; see $FIREFOX_LOG"
  sleep 0.2
done
log "Firefox ready in $((SECONDS - browser_start))s"

run_start=$SECONDS
# The driver registers one user, far below the per-IP limit the one-file rule protects.
TS_E2E_ALLOW_MULTI_FILE=1 FIREFOX_BIDI_PORT=$bidi_port \
  "$SCRIPT_DIR/e2e-env.sh" --dashboard-dir "$dist" "$worktree" -- bun "$DRIVER" &
E2E_PID=$!
status=0
wait "$E2E_PID" || status=$?
E2E_PID=""
log "server and browser run took $((SECONDS - run_start))s; exit $status"
exit "$status"
