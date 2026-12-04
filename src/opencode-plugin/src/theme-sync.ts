import type { ApiClient, components } from '@token-splitwise/sdk'
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { type Config, type Env, createApiClient, serverFetch } from './config'
import { isRecord } from './format'

const THEME_ID = /^[a-z0-9][a-z0-9-]{0,31}$/
const POLL_MS = 5_000

// The same lookup as OpenCode 2.4's TUI, which writes the /theme choice to this file.
export function cliConfigPath(env: Env): string | undefined {
  if (env.OPENCODE_CONFIG_DIR) return join(env.OPENCODE_CONFIG_DIR, 'cli.json')
  const base = env.XDG_CONFIG_HOME || (env.HOME && join(env.HOME, '.config'))
  return base ? join(base, 'opencode', 'cli.json') : undefined
}

/** OpenCode shows its "opencode" theme when no name can be read; null is a name the API refuses. */
export function themeName(env: Env): string | null {
  const name =
    nameIn(env.OPENCODE_CLI_CONFIG_CONTENT) ?? nameIn(readCliConfig(env))
  if (name === undefined) return 'opencode'
  return THEME_ID.test(name) ? name : null
}

function readCliConfig(env: Env): string | undefined {
  const path = cliConfigPath(env)
  try {
    return path === undefined ? undefined : readFileSync(path, 'utf8')
  } catch {
    return undefined
  }
}

function nameIn(text: string | undefined): string | undefined {
  if (text === undefined) return undefined
  try {
    const doc: unknown = Bun.JSONC.parse(text)
    const name =
      isRecord(doc) && isRecord(doc.theme) ? doc.theme.name : undefined
    return typeof name === 'string' ? name : undefined
  } catch {
    return undefined
  }
}

type Preferences = components['schemas']['PreferencesUpdate']

/**
 * Sends one call at a time and never rejects. Skips a body that was accepted or refused last time;
 * a PUT that got no answer, a 5xx or a 429 is sent again on the next call.
 */
function preferencesSender(
  client: ApiClient
): (body: Preferences) => Promise<void> {
  let sent: string | undefined
  let queue = Promise.resolve()
  const logged = new Set<string>()
  const fail = (kind: string) => {
    if (logged.has(kind)) return
    logged.add(kind)
    console.debug(`[token-splitwise] theme sync failed: ${kind}`)
  }
  const send = async (body: Preferences) => {
    const key = JSON.stringify(body)
    if (key === sent) return
    try {
      const { response } = await client.PUT('/me/preferences', { body })
      // Repeating a refused body gets the same refusal; only a change is worth another try.
      if (response.status < 500 && response.status !== 429) sent = key
      if (!response.ok) fail(`HTTP ${response.status}`)
    } catch {
      fail('no response')
    }
  }
  return (body) => (queue = queue.then(() => send(body)))
}

export function startThemeSync({
  client,
  env,
  mode,
  pollMs = POLL_MS,
}: {
  readonly client: ApiClient
  readonly env: Env
  readonly mode: () => unknown
  readonly pollMs?: number
}): () => void {
  const send = preferencesSender(client)
  let timer: ReturnType<typeof setTimeout> | undefined
  let stopped = false
  const poll = async () => {
    const current = mode()
    await send({
      theme: themeName(env),
      mode: current === 'dark' || current === 'light' ? current : null,
      source: 'tui',
    })
    if (!stopped) timer = setTimeout(() => void poll(), pollMs)
  }
  void poll()
  return () => {
    stopped = true
    clearTimeout(timer)
  }
}

/** The desktop app's report as a body the API accepts; a theme name it cannot carry is null, as in the TUI. */
export function preferencesFrom(input: unknown): Preferences | undefined {
  if (!isRecord(input) || Object.keys(input).length !== 2) return undefined
  const { theme, mode } = input
  if (theme !== null && typeof theme !== 'string') return undefined
  if (mode !== null && mode !== 'light' && mode !== 'dark') return undefined
  return { theme: theme !== null && THEME_ID.test(theme) ? theme : null, mode }
}

/**
 * The server half's end of the desktop app's theme report: the session token stays in this
 * process, and nothing is sent without one.
 */
export function themeReporter(
  currentConfig: () => Config | undefined,
  fetchImpl: typeof fetch
): (input: unknown) => Promise<Record<string, never>> {
  let session:
    { config: Config; send: (body: Preferences) => Promise<void> } | undefined
  return async (input) => {
    const body = preferencesFrom(input)
    const config = currentConfig()
    if (body === undefined || config?.sessionToken === undefined) return {}
    if (
      session?.config.sessionToken !== config.sessionToken ||
      session.config.apiBaseUrl !== config.apiBaseUrl
    )
      session = {
        config,
        send: preferencesSender(
          createApiClient(config, serverFetch(config.apiBaseUrl, fetchImpl))
        ),
      }
    // Only the desktop app calls this RPC, so the source is set here rather than trusted from it.
    await session.send({ ...body, source: 'gui' })
    return {}
  }
}
