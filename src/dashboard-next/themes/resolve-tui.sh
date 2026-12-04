#!/usr/bin/env bash
# Step 2 of regenerating tui-resolved.json: runs OpenCode's terminal theme
# resolver, unchanged, from the scratch dir step 1 prepared. It must run
# inside a private network namespace, with HOME and every XDG_* directory in
# the scratch dir:
#
#   unshare -rn themes/resolve-tui.sh <scratch-dir>
[ "$(ip -o link | wc -l)" = 1 ] && ip -o link | grep -q ': lo:' \
  || { echo "refusing: not inside a private netns (run under unshare -rn)"; exit 3; }
set -euo pipefail

[ $# -eq 1 ] || { echo "usage: unshare -rn $0 <scratch-dir>" >&2; exit 2; }
work=$(realpath "$1")
here=$(cd "$(dirname "$0")" && pwd)
mkdir -p "$work"/home/{config,data,cache,state,runtime}
chmod 700 "$work/home/runtime"

exec env -i PATH="$PATH" HOME="$work/home" \
  XDG_CONFIG_HOME="$work/home/config" XDG_DATA_HOME="$work/home/data" \
  XDG_CACHE_HOME="$work/home/cache" XDG_STATE_HOME="$work/home/state" \
  XDG_RUNTIME_DIR="$work/home/runtime" \
  bun "$here/resolve-tui.ts" "$work" "$here/../src/vendor/opencode-tui-themes/assets" \
  "$here/tui-resolved.json"
