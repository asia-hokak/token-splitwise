#!/usr/bin/env bash
# Step 1 of regenerating tui-resolved.json (see src/vendor/VENDORED.md,
# "Bumping OpenCode"). Copies OpenCode's terminal theme code out of a clone
# and installs what it needs. It runs none of OpenCode's code: the copy is a
# git archive, and bun install runs with install scripts disabled.
#
# Usage: themes/prepare-tui-resolver.sh <opencode-clone> <scratch-dir>
#   <opencode-clone>  a read-only clone of anomalyco/opencode holding the tag below
#   <scratch-dir>     emptied and refilled; keep it out of the tracked tree
set -euo pipefail

TAG=v2.4.4
COMMIT=5b84793faccfc258d866080ae3d9bdc3586c6ae9

[ $# -eq 2 ] || { echo "usage: $0 <opencode-clone> <scratch-dir>" >&2; exit 2; }
clone=$(realpath "$1")
work=$(realpath -m "$2")

if [ "$(git -C "$clone" rev-parse "$TAG^{commit}")" != "$COMMIT" ]; then
  echo "$clone: $TAG is not $COMMIT" >&2
  exit 1
fi

rm -rf "$work"
mkdir -p "$work"
git -C "$clone" archive "$COMMIT" packages/theme packages/tui/src/theme package.json |
  tar -x -C "$work"

# A workspace of packages/theme alone, with OpenCode's catalog copied as is,
# so @opentui/core and effect install at OpenCode's own pins.
mv "$work/package.json" "$work/opencode-package.json"
bun -e '
  const [from, to] = process.argv.slice(1)
  const { workspaces } = await Bun.file(from).json()
  const manifest = {
    name: "tui-resolver",
    private: true,
    workspaces: { packages: ["packages/theme"], catalog: workspaces.catalog },
  }
  await Bun.write(to, JSON.stringify(manifest, null, 2) + "\n")
' "$work/opencode-package.json" "$work/package.json"
(cd "$work" && bun install --production --ignore-scripts --linker hoisted)
echo "prepared $work; now run: unshare -rn $(dirname "$0")/resolve-tui.sh $work"
