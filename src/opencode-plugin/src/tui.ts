import type { ApiClient } from '@token-splitwise/sdk'
import { borrow } from './borrow'
import {
  type Config,
  type ConfigResult,
  type Env,
  SESSION_TOKEN_SOURCE,
  createApiClient,
  loadConfig,
} from './config'
import { CommandError, failureMessage } from './errors'
import { lend } from './lend'
import { warnOnModelFallback } from './model-fallback'
import { startNotifier } from './notifier'
import { PROVIDER_ID } from './server'
import { readSettings } from './settings-file'
import { splitwise } from './splitwise'

// Hand-typed slice of @opencode/plugin/tui 2.4.1 (Context.ui, keymap, storage, client, data),
// for the same reason as the slice in server.ts.
export interface SelectOption<Value> {
  readonly title: string
  readonly value: Value
  readonly description?: string
  readonly footer?: string
  readonly category?: string
}

export interface Ui {
  readonly dialog: {
    set(options: { readonly size?: 'medium' | 'large' | 'xlarge' }): void
    alert(options: {
      readonly title: string
      readonly message: string
    }): Promise<void>
    confirm(options: {
      readonly title: string
      readonly message: string
      readonly label?: { readonly confirm?: string; readonly cancel?: string }
    }): Promise<boolean | undefined>
    prompt(options: {
      readonly title: string
      readonly description?: string
      readonly placeholder?: string
      readonly value?: string
    }): Promise<string | undefined>
    select<Value>(options: {
      readonly title: string
      readonly placeholder?: string
      readonly options: readonly SelectOption<Value>[]
      readonly current?: Value
    }): Promise<Value | undefined>
  }
  readonly toast: {
    show(options: {
      readonly title?: string
      readonly message: string
      readonly variant?: 'info' | 'success' | 'warning' | 'error'
      readonly sessionID?: string
    }): void
  }
}

export interface ModelRef {
  readonly providerID: string
  readonly id: string
}

export interface CatalogModel extends ModelRef {
  readonly name: string
}

export type ConfigEntry =
  | {
      readonly type: 'document'
      readonly info: {
        readonly model?:
          string | { readonly providerID: string; readonly model: string }
      }
    }
  | { readonly type: 'directory' }

export interface TuiEvents {
  'session.step.started': {
    readonly data: {
      readonly sessionID: string
      readonly agent: string
      readonly model: ModelRef
    }
  }
  'config.updated': unknown
}

export interface SlashCommand {
  readonly id: string
  readonly title: string
  readonly slash: { readonly name: string }
  readonly run: () => Promise<void>
}

export interface TuiContext {
  readonly options: Readonly<Record<string, unknown>>
  readonly ui: Ui
  readonly keymap: {
    layer(
      factory: () => {
        readonly mode: 'global'
        readonly commands: readonly SlashCommand[]
      }
    ): void
  }
  readonly storage: {
    store<Value extends object>(
      key: string,
      options: { readonly initial: Value }
    ): readonly [Value, (mutation: (draft: Value) => void) => Promise<void>]
  }
  readonly client: {
    readonly config: { get(): Promise<readonly ConfigEntry[]> }
  }
  readonly data: {
    on<Type extends keyof TuiEvents>(
      type: Type,
      handler: (event: TuiEvents[Type]) => void
    ): () => void
    readonly location: {
      readonly agent: {
        list():
          | readonly { readonly id: string; readonly model?: ModelRef }[]
          | undefined
      }
      readonly model: { list(): readonly CatalogModel[] | undefined }
    }
  }
}

interface Saved {
  lastEventId?: string
  seenIds?: string[]
}

export type Command = (ui: Ui, client: ApiClient) => Promise<void>

const MISSING_SESSION_MESSAGE = `Set TOKEN_SPLITWISE_SESSION_TOKEN to a session token from ${SESSION_TOKEN_SOURCE}, then restart OpenCode.`
const REQUEST_TIMEOUT_MS = 10_000
const KEY_REFUSED_MESSAGE =
  "The server refused TOKEN_SPLITWISE_API_KEY (HTTP 401). Create a key in the dashboard's Settings → API keys, set it, then restart OpenCode."
const MISSING_KEY_MESSAGE =
  'To use models shared with you, set TOKEN_SPLITWISE_API_KEY (dashboard Settings → API keys) and restart OpenCode.'

export default {
  id: PROVIDER_ID,
  setup(ctx: TuiContext) {
    setupCommands(ctx, process.env, fetch)
    const { loaded, notes } = loadTuiConfig(ctx, process.env)
    if (notes.length > 0) showWarning(ctx.ui, notes.join(' '))
    if (loaded.status === 'not_configured') return
    const [saved, save] = ctx.storage.store<Saved>('notifier', { initial: {} })
    const { config } = loaded
    checkProxyKey(ctx.ui, config, fetch).catch(() => {})
    const stopWarning = warnOnModelFallback(
      ctx,
      config.sessionToken === undefined
        ? undefined
        : createApiClient(config, serverFetch(config.apiBaseUrl, fetch))
    )
    const controller = new AbortController()
    const stopped = startNotifier({
      config,
      signal: controller.signal,
      toast: (toast) => ctx.ui.toast.show(toast),
      saved,
      save: (state) =>
        save((draft) => {
          draft.lastEventId = state.lastEventId
          draft.seenIds = state.seenIds
        }),
    })
    return () => {
      stopWarning()
      controller.abort()
      return stopped
    }
  },
}

export function setupCommands(
  ctx: TuiContext,
  env: Env,
  fetchImpl: typeof fetch
): void {
  const run = (command: Command) => () =>
    runCommand(ctx, env, fetchImpl, command)
  const commands: SlashCommand[] = [
    {
      id: 'token-splitwise.borrow',
      title: 'Borrow: providers shared with you',
      slash: { name: 'borrow' },
      run: run(borrow),
    },
    {
      id: 'token-splitwise.lend',
      title: 'Lend: share your providers',
      slash: { name: 'lend' },
      run: run(lend),
    },
    {
      id: 'token-splitwise.splitwise',
      title: 'Splitwise: balances, expenses and settle up',
      slash: { name: 'splitwise' },
      run: run(splitwise),
    },
  ]
  // "base" mode is inactive while the prompt has focus, so slash completion would miss the commands.
  ctx.keymap.layer(() => ({ mode: 'global', commands }))
}

/** Never rejects: every failure becomes one error toast. */
export async function runCommand(
  ctx: TuiContext,
  env: Env,
  fetchImpl: typeof fetch,
  command: Command
): Promise<void> {
  const { loaded, notes } = loadTuiConfig(ctx, env)
  const explained = (message: string) => [message, ...notes].join(' ')
  if (loaded.status === 'not_configured') {
    showError(
      ctx.ui,
      explained(`Token Splitwise is not configured: ${loaded.reason}.`)
    )
    return
  }
  const { config } = loaded
  if (config.sessionToken === undefined) {
    showError(ctx.ui, explained(MISSING_SESSION_MESSAGE))
    return
  }
  try {
    await command(
      ctx.ui,
      createApiClient(config, serverFetch(config.apiBaseUrl, fetchImpl))
    )
  } catch (error) {
    showError(ctx.ui, failureMessage(error))
  }
}

function loadTuiConfig(
  ctx: TuiContext,
  env: Env
): { loaded: ConfigResult; notes: string[] } {
  const { settings, problem } = readSettings(env)
  const loaded = loadConfig(ctx.options, env, settings)
  const notice = loaded.status === 'configured' ? loaded.notice : undefined
  return {
    loaded,
    notes: [problem, notice].flatMap((note) =>
      note === undefined ? [] : [`${note}.`]
    ),
  }
}

function serverFetch(baseUrl: string, fetchImpl: typeof fetch): typeof fetch {
  const origin = new URL(baseUrl).origin
  const guarded = async (input: RequestInfo | URL, init?: RequestInit) => {
    try {
      return await fetchImpl(input, {
        ...init,
        // A redirect could carry the session token or API key to another origin.
        redirect: 'error',
        signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
      })
    } catch (error) {
      const timedOut = error instanceof Error && error.name === 'TimeoutError'
      throw new CommandError(
        timedOut
          ? `The Token Splitwise server at ${origin} did not answer within ${REQUEST_TIMEOUT_MS / 1000} s.`
          : `Could not reach the Token Splitwise server at ${origin}.`
      )
    }
  }
  // Bun's `typeof fetch` also requires `preconnect`, which openapi-fetch never calls.
  return guarded as unknown as typeof fetch
}

/** The server half's console warnings reach no screen in OpenCode 2.4.1, so the TUI checks the key. */
export async function checkProxyKey(
  ui: Ui,
  { proxyBaseUrl, apiKey, sessionToken }: Config,
  fetchImpl: typeof fetch
): Promise<void> {
  if (apiKey === undefined) {
    // Info, not a warning: a lender who never borrows needs no key.
    if (sessionToken !== undefined)
      ui.toast.show({
        title: 'Token Splitwise',
        message: MISSING_KEY_MESSAGE,
        variant: 'info',
      })
    return
  }
  let message: string | undefined
  try {
    const response = await serverFetch(proxyBaseUrl, fetchImpl)(
      `${proxyBaseUrl}/models`,
      { headers: { Authorization: `Bearer ${apiKey}` } }
    )
    if (response.status === 401) message = KEY_REFUSED_MESSAGE
  } catch {
    message = `Token Splitwise couldn't reach ${new URL(proxyBaseUrl).origin} to load its models. Check TOKEN_SPLITWISE_URL and that the server is running, then restart OpenCode.`
  }
  if (message !== undefined)
    ui.toast.show({ title: 'Token Splitwise', message, variant: 'warning' })
}

function showError(ui: Ui, message: string): void {
  ui.toast.show({ title: 'Token Splitwise', message, variant: 'error' })
}

function showWarning(ui: Ui, message: string): void {
  ui.toast.show({ title: 'Token Splitwise', message, variant: 'warning' })
}
