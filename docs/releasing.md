# Branches and releases

## Branches

| Branch | Purpose |
|---|---|
| `main` | Development trunk; always green |
| `release/vX.Y` | Stabilisation of one release line, cut from `main`. Takes fixes only; holds the `vX.Y.Z` tags |
| `<type>/<scope>-<slug>` | One change, branched off `main`. `type` is `feat`, `fix`, `test`, `docs`, `ci`, `chore`, `refactor`, `perf` or `build` |

CI runs on every push and pull request to `main` and `release/**`.

## Cutting a release

```sh
git switch -c release/v0.1 main
```

## Fixes

A fix lands on `main` first, then is copied to the release branch:

```sh
git switch release/v0.1
git cherry-pick -x <sha>    # -x records the source commit
```

Never fix only on the release branch, or the next release loses the fix.

## Preparing the release

On the release branch, in two commits:

1. Set `"version"` in `package.json` and in each workspace's `package.json` (`src/dashboard`,
   `src/opencode-plugin`, `src/sdk`), then run `bun install` so `bun.lock` records it.
2. Add the version's section to `CHANGELOG.md`, then cherry-pick that commit onto `main`.

## Checking and tagging

Check a clean checkout of the release branch, and tag it there once every gate passes:

```sh
git worktree add --detach ../ts-release release/v0.1
cd ../ts-release
deploy/release-check.sh
git tag -a v0.1.0 -m "v0.1.0"
cd - && git worktree remove ../ts-release
```

`release-check.sh` runs every gate (Bun, Go, the black-box suites in `tests/`, image build,
Compose smoke test) under a timeout and prints one PASS/FAIL line per gate; it exits non-zero on
any failure. The black-box suites take most of the run, a few minutes. It needs Go, Bun, Docker
with Compose v2, `openssl`, `curl` and `timeout`.

## Pushing

Nothing pushes automatically. Pushing the branch and the tag is a deliberate, manual step:

```sh
git push origin release/v0.1 v0.1.0
```

## Patch releases

Cherry-pick further fixes onto `release/v0.1`, bump the version to `0.1.1` with its CHANGELOG
section, run the check again and tag `v0.1.1`.
