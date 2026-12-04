import type { ApiClient, components } from '@token-splitwise/sdk'
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import type { Env } from './config'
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

/** Never rejects; a PUT that got no answer, a 5xx or a 429 is retried on the next poll. */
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
  let sent: string | undefined
  let timer: ReturnType<typeof setTimeout> | undefined
  let stopped = false
  const logged = new Set<string>()
  const fail = (kind: string) => {
    if (logged.has(kind)) return
    logged.add(kind)
    console.debug(`[token-splitwise] theme sync failed: ${kind}`)
  }
  const poll = async () => {
    try {
      const current = mode()
      const body: components['schemas']['PreferencesUpdate'] = {
        theme: themeName(env),
        mode: current === 'dark' || current === 'light' ? current : null,
      }
      const key = JSON.stringify(body)
      if (key !== sent) {
        const { response } = await client.PUT('/me/preferences', { body })
        // Repeating a refused body gets the same refusal; only a change is worth another try.
        if (response.status < 500 && response.status !== 429) sent = key
        if (!response.ok) fail(`HTTP ${response.status}`)
      }
    } catch {
      fail('no response')
    }
    if (!stopped) timer = setTimeout(() => void poll(), pollMs)
  }
  void poll()
  return () => {
    stopped = true
    clearTimeout(timer)
  }
}
