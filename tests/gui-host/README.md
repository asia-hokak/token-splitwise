# GUI host test

Runs the plugin's GUI half (`src/opencode-plugin/src/gui.cjs`) inside OpenCode's own web app,
version **v2.4.1**, built from source, and drives it in headless Firefox. It is opt-in: the gate
runs it only with `GATE_GUI_HOST=1`.

What runs is real: OpenCode's palette, composer, dialogs and toasts; `opencode serve` loading
`src/opencode-plugin` by path; the plugin's server half over RPC; and a Token Splitwise server
and Postgres from `tests/scripts/e2e-env.sh --no-dashboard`. The only glue is `web/entry.tsx`,
which Vite serves in place of the app's own entry. It registers the server as the desktop app's
built-in sidecar and lists plugin GUI bundles from it, as OpenCode Desktop's main process does.
Nothing in the checkout is edited.

Checks (`drive.mjs`, then `seed.ts check` on the server):

- `GET /api/provider`, `/api/provider/token-splitwise` and `/api/model` on `opencode serve` list
  the plugin's provider and models, and hold its API key (the seeded user's, made by the
  throwaway server) 0 times: the plugin sends it from a `model.request` hook, not in settings.
- `/friends` from the palette (Ctrl+K): the select, the "Add a friend" prompt with a 404 handle
  and then a real one, and the remove-friend confirm, which is cancelled. The `/friends` slash
  command in a session's composer opens the same select.
- `/friends` → Friend requests → Decline on the seeded incoming request opens the
  decline-friend-request confirm, which Enter on its focused Cancel cancels.
- Each step's dialog shows, and focus starts on the select's search box, the prompt's input,
  **Cancel** in the remove-friend and decline-friend-request confirms, and OK in an alert.
- The Splitwise Balances and Borrow "ready to use" alerts keep their line breaks and indents.
- On the server, the stranger has a pending friend request from the GUI's user, the
  cancelled remove left the friendship in place, and the cancelled decline left the incoming
  request pending.

## The OpenCode checkout

The test needs a checkout at `tmp/ref/opencode` (git-ignored), at tag `v2.4.1`, with its
dependencies installed. Create it once (this is the only step that uses the network):

```bash
git clone --branch v2.4.1 --depth 1 https://github.com/anomalyco/opencode tmp/ref/opencode
(cd tmp/ref/opencode && bun install --frozen-lockfile)
```

`OPENCODE_REF=<path>` uses a checkout elsewhere. Unset, a git worktree (say, one under
`tmp/worktrees/`) without its own `tmp/ref/opencode` uses the main worktree's. When the checkout
is missing, not at `v2.4.1`, or has no `node_modules`, the test prints one
`gui-host: SKIP: <reason>` line, naming the path(s) it looked at, and exits 0. It never clones,
fetches or installs.

## Running

```bash
tests/gui-host/run.sh <server-worktree>          # on its own
GATE_GUI_HOST=1 tests/scripts/gate.sh <server-worktree>
```

It needs Linux with unprivileged user namespaces (`unshare`), `ip`, `socat`, `curl`, Bun, Node
and Firefox at `/usr/lib/firefox/firefox` (`FIREFOX=<path>` for another). Firefox only: the
browser is started through the checkout's own Playwright with `channel: "moz-firefox"`, so no
Playwright browser is downloaded.

OpenCode, Vite and Firefox run in a private network and pid namespace with an empty environment;
HOME, every XDG directory and TMPDIR are in a run directory under `tmp/runtime/`, removed at exit.
The namespace has no route out: only the Token Splitwise server is reachable, through a 0600 unix
socket. When the run ends, the kernel ends every process in it. Vite's dependency cache is kept
in `tmp/cache/gui-host-vite`, and logs (serve, Vite, a screenshot on failure) in
`tmp/logs/gui-host-<id>/`.
