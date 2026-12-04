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

## Checking, pushing and tagging

Tag only a commit that passed CI as well as the release check: only CI runs `govulncheck`,
`bun audit`, actionlint and gitleaks, which all need the network. Nothing pushes
automatically; each push is a deliberate, manual step.

1. Run the release check on a clean checkout of the release branch:

   ```sh
   git worktree add --detach ../ts-release release/v0.1
   (cd ../ts-release && deploy/release-check.sh)
   git worktree remove ../ts-release
   ```

2. Push the branch: `git push origin release/v0.1`.
3. Wait for CI on that push to pass on GitHub.
   If the push started no run (CI never ran on the branch's current head),
   `gh workflow run CI --ref release/v0.1` starts one; follow it with
   `gh run list --branch release/v0.1` as in step 4.
4. Tag the exact commit that CI run checked, not the branch, which may have moved since:
   `git tag -a v0.1.0 -m "v0.1.0" <sha>`. The sha is on the green run's page in GitHub Actions,
   or in `gh run list --branch release/v0.1 --json headSha,conclusion`. If
   `git rev-parse release/v0.1` no longer prints that sha, start again from step 1.
5. Push the tag: `git push origin v0.1.0`.

### The release check

`deploy/release-check.sh` runs these gates in order, each under a timeout, and prints one
`PASS`, `FAIL` or `SKIP` line per gate: `clean-checkout`, `bun-install`, `bun-lint`,
`bun-typecheck`, `bun-test`, `bun-build`, `bun-format-check`, `sdk-check-generated`,
`black-box`, `go-fmt`, `go-vet`, `go-build`, `go-test-race`, `db-private`,
`compose-services`, `pinned-images`, `image`, `compose`, `dashboard`, `backup-restore`,
`tls`. A failed `bun-install` skips the other Bun gates and `black-box`, and a failed
`image` skips the four after it. It exits non-zero if any gate fails. It needs `bash`,
`git`, `go` (with `gofmt`), `bun`, Docker with Compose v2, `jq`, `curl`, `openssl` and
`timeout`.

## Patch releases

Cherry-pick further fixes onto `release/v0.1`, bump the version to `0.1.1` with its CHANGELOG
section, then check, push and tag `v0.1.1` as above.
