import { readFileSync } from "node:fs"
import { fileURLToPath } from "node:url"

const REF = process.env.GUI_HOST_REF
const CACHE = process.env.GUI_HOST_VITE_CACHE
if (!REF || !CACHE) throw new Error("GUI_HOST_REF and GUI_HOST_VITE_CACHE must be set; run tests/gui-host/run.sh")
const APP = `${REF}/packages/app`
const ENTRY = `${APP}/src/entry.tsx`
const OURS = fileURLToPath(new URL("entry.tsx", import.meta.url))
const base = (await import(/* @vite-ignore */ `${APP}/vite.config.ts`)).default

// Served under the ref's own entry id, so its imports resolve inside the ref and nothing there is edited.
const swapEntry = {
  name: "gui-host:entry",
  enforce: "pre" as const,
  load(id: string) {
    if (id.split("?")[0] === ENTRY) return readFileSync(OURS, "utf8")
  },
}

export default {
  ...base,
  root: APP,
  configFile: false,
  plugins: [swapEntry, ...base.plugins],
  // No file watcher: a host whose inotify watches are used up fails with ENOSPC. HMR stays on,
  // because the dependency optimizer reloads the page through it on a cold cache.
  server: { ...base.server, host: "127.0.0.1", port: 3000, strictPort: true, watch: null, hmr: { port: 3001 } },
  cacheDir: CACHE,
}
