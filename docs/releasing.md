# Branches and releases

The branch model follows [digitaljhelms' branching standards](https://gist.github.com/digitaljhelms/4287848),
with `main` in place of the gist's `master`.

## Branches

| Branch           | Purpose                                       | From                        | Into                |
| ---------------- | --------------------------------------------- | --------------------------- | ------------------- |
| `main`           | Working trunk; always green                   | —                           | —                   |
| `stable`         | What is released; every `vX.Y.Z` tag is on it | —                           | —                   |
| `feature-<slug>` | A feature, test, docs, CI or refactor change  | `main`                      | `main`              |
| `bug-<slug>`     | A fix for the next release                    | `main`                      | `main`              |
| `hotfix-<slug>`  | A fix for what is already released            | the release tag on `stable` | `stable` and `main` |

`<slug>` is 2–5 kebab-case words naming the component and the outcome, e.g.
`bug-proxy-stream-cancel-on-revoke`. Every merge uses `git merge --no-ff`.

CI runs on every push and pull request to `main` and `stable`. `gh workflow run CI --ref <branch>`
starts it by hand on any branch.

## Releasing

Tag only a commit that passed CI as well as the release check: only CI runs `govulncheck`,
`bun audit`, actionlint, shellcheck and gitleaks. Nothing pushes automatically; each push is a
deliberate, manual step.

1. Run the release check on a clean checkout of `main`:

   ```sh
   git worktree add --detach ../ts-release main
   (cd ../ts-release && deploy/release-check.sh)
   git worktree remove ../ts-release
   ```

2. Merge `main` into `stable`: `git switch stable && git merge --no-ff main`.
3. Commit the release-only changes on `stable`:
   - Set `"version"` in `package.json` and in each workspace's `package.json` (`src/dashboard`,
     `src/opencode-plugin`, `src/sdk`), then run `bun install` so `bun.lock` records it.
   - Add the version's section to `CHANGELOG.md`.

   Then bring them to `main`: `git switch main && git merge --no-ff stable`.

4. Push `stable`: `git push origin stable`.
5. Wait for CI on that push to pass on GitHub. If the push started no run,
   `gh workflow run CI --ref stable` starts one.
6. Tag the exact commit that CI run checked, not the branch, which may have moved since:
   `git tag -a vX.Y.Z -m "vX.Y.Z" <sha>`. The sha is on the green run's page in GitHub Actions,
   or in `gh run list --branch stable --json headSha,conclusion`. If `git rev-parse stable` no
   longer prints that sha, start again from step 1.
7. Push the tag: `git push origin vX.Y.Z`.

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

## Hotfixes

A hotfix fixes the released version without shipping what is new on `main`.

1. Branch from the released tag: `git switch -c hotfix-<slug> vX.Y.Z`.
2. Make the fix. Bump the patch version and add its `CHANGELOG.md` section on the same branch,
   as in step 3 above, so both merges below carry them.
3. Merge it into `stable`: `git switch stable && git merge --no-ff hotfix-<slug>`.
4. Run the release check on a clean checkout of `stable`, then push, wait for CI and tag
   `vX.Y.(Z+1)` as in steps 4–7 above.
5. Merge it into `main` too, or the next release loses the fix:
   `git switch main && git merge --no-ff hotfix-<slug>`.
