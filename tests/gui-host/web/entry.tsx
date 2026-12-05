// The ref's web entry, plus what OpenCode Desktop adds: the server as the built-in sidecar, which
// plugin GUIs get as ctx.client, and a bridge that lists their bundles from that server, as desktop
// main does (packages/desktop/src/main/plugin/host.ts). The web build alone runs built-ins only.
import "@/runtime/polyfills"
import { render } from "solid-js/web"
import { AppBaseProviders, AppInterface } from "@/app"
import { loadInitialLocale } from "@/runtime/i18n/language"
import { PlatformProvider } from "@/runtime/platform/platform"
import { createWebPlatform } from "@/runtime/platform/web"
import { ServerConnection } from "@/runtime/server/registry"

const params = new URLSearchParams(location.search)
const url = "http://127.0.0.1:4096"
const password = params.get("pw") ?? ""
const auth = { Authorization: `Basic ${btoa(`opencode:${password}`)}` }
const get = (path: string) =>
  fetch(`${url}${path}`, { headers: auth }).then((r) => (r.ok ? r.json() : Promise.reject(new Error(`${path} ${r.status}`))))
const server = { type: "sidecar", variant: "base", http: { url, password } } as ServerConnection.Any

async function pluginGuis() {
  const listed = (await get("/api/plugin")).data as { id: string; features: { gui?: boolean } }[]
  const plugins = []
  for (const plugin of listed.filter((p) => p.features.gui)) {
    const bundle = (await get(`/api/plugin/gui?id=${encodeURIComponent(plugin.id)}`)).data
    plugins.push({ id: plugin.id, revision: bundle.revision, code: bundle.code, options: bundle.options ?? {} })
  }
  ;(window as any).__guiHost = { plugins: plugins.map((p) => p.id), serverKey: ServerConnection.key(server) }
  return { plugins, reserved: [] }
}

const bridge = {
  packaged: false,
  call: async () => {
    throw new Error("no main process")
  },
  subscribe: async () => ({ available: false }),
  on: () => () => {},
  embed() {},
  capture: async () => undefined,
  runMenubarItem() {},
  configure() {},
  pluginGuis,
  manager: {
    initial: Promise.resolve([]),
    list: async () => (await pluginGuis()).plugins.map((p) => ({ id: p.id, builtin: false, enabled: true, server: true })),
    enable: async () => {},
    disable: async () => {},
    reload: async () => {},
  },
}

const web = createWebPlatform("2.4.1")
const platform = { ...web.platform, plugins: bridge } as any
const root = document.getElementById("root")!
root.dataset.opencodeMounted = ""
void loadInitialLocale().then((locale) =>
  render(
    () => (
      <PlatformProvider value={platform}>
        <AppBaseProviders locale={locale}>
          <AppInterface canonicalLocalServer={ServerConnection.key(server)} servers={[server]} />
        </AppBaseProviders>
      </PlatformProvider>
    ),
    root,
  ),
)
