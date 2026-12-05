import { type ApiClient, ApiError, unwrap } from '@token-splitwise/sdk'
import { createHash } from 'node:crypto'
import { borrow } from './borrow'
import {
  type Config,
  type ConfigResult,
  type Env,
  createApiClient,
  loadConfig,
  serverFetch,
} from './config'
import { PROVIDER_ID, type ReloadResult, SETTINGS_RPC } from './constants'
import { failureMessage } from './errors'
import { followTerminalWidth, isRecord, toast } from './format'
import { friends } from './friends'
import { startKeepFresh } from './keep-fresh'
import { lend } from './lend'
import { warnOnModelFallback } from './model-fallback'
import { reloadOnShareNews } from './models-reload'
import { startNotifier } from './notifier'
import { type Apply, SETTINGS, SETTINGS_OPTION, openSettings } from './settings'
import { readSettings } from './settings-file'
import { splitwise } from './splitwise'
import { startThemeSync } from './theme-sync'

// Hand-typed slice of @opencode/plugin/tui 2.4.1 (Context.ui, keymap, storage, client, data),
// for the same reason as the slice in server.ts. The credential, provider and model lists are
// OpenCode 2.4.4's; their answers are parsed as untrusted in opencode-providers.ts.
export interface SelectOption<Value> {
  readonly title: string
  readonly value: Value
  readonly description?: string
  readonly footer?: string
  readonly category?: string
  readonly disabled?: boolean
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
      // OpenCode's TUI confirm ignores it; setupCommands asks with cancelFirst instead.
      readonly danger?: boolean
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
  readonly renderer?: { readonly width: number }
  readonly themeMode: 'dark' | 'light'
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
    readonly credential: { list(): Promise<unknown> }
    readonly provider: { list(): Promise<unknown> }
    readonly model: { list(): Promise<unknown> }
    rpc(definition: typeof SETTINGS_RPC): {
      reload(input: Record<string, never>): Promise<unknown>
    }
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
  owner?: string
  lastEventId?: string
  seenIds?: string[]
}

export interface CommandContext {
  /** The Token Splitwise server's origin, as the user configured it. */
  readonly origin: string
  /** The account keep-fresh remembers a login for, hashed like the notifier's position. */
  readonly owner: string
  readonly opencode: TuiContext['client']
  readonly storage: TuiContext['storage']
  readonly reloadModels: () => void
}

/** Resolves to SETTINGS when the user asked for the Settings screen. */
export type Command = (
  ui: Ui,
  client: ApiClient,
  context: CommandContext
) => Promise<typeof SETTINGS | undefined | void>

const MISSING_SESSION_MESSAGE = 'Token Splitwise has no session token yet.'
const KEY_REFUSED_MESSAGE =
  'The server refused the Token Splitwise API key (HTTP 401). Set a new one in /splitwise → Settings.'
const MISSING_KEY_MESSAGE =
  'To use models shared with you, add an API key in /splitwise → Settings.'

interface Background {
  restart(): Promise<void>
  stop(): Promise<void>
}

export default {
  id: PROVIDER_ID,
  setup(ctx: TuiContext) {
    const background = startBackground(ctx, process.env, fetch)
    setupCommands(ctx, process.env, fetch, () => applySettings(ctx, background))
    return background.stop
  },
}

/** The notifier, the model-fallback warning and the theme sync, restartable after the settings change. */
export function startBackground(
  ctx: TuiContext,
  env: Env,
  fetchImpl: typeof fetch
): Background {
  const [saved, save] = ctx.storage.store<Saved>('notifier', { initial: {} })
  let stopRunning = async () => {}

  const start = async () => {
    const { loaded, notes } = loadTuiConfig(ctx, env)
    if (notes.length > 0) toast(ctx.ui, notes.join(' '), 'warning')
    if (loaded.status === 'not_configured') return
    const { config } = loaded
    checkProxyKey(ctx.ui, config, fetchImpl).catch(() => {})
    const client =
      config.sessionToken === undefined
        ? undefined
        : createApiClient(config, serverFetch(config.apiBaseUrl, fetchImpl))
    // Before any await, so a model step right after setup is not missed.
    const stopWarning = warnOnModelFallback(ctx, client)
    const stopThemeSync =
      client === undefined
        ? () => {}
        : startThemeSync({ client, env, mode: () => ctx.themeMode })
    const controller = new AbortController()
    const shareNews = reloadOnShareNews(() => reloadModels(ctx))
    let stopped = Promise.resolve()
    stopRunning = async () => {
      stopWarning()
      stopThemeSync()
      shareNews.stop()
      controller.abort()
      await stopped
    }
    // A stream position belongs to one account on one server, across OpenCode restarts too.
    const owner = positionOwner(config)
    if (saved.owner !== owner)
      await save((draft) => {
        draft.owner = owner
        delete draft.lastEventId
        delete draft.seenIds
      })
    // Here, not in the server half: only the TUI client lists OpenCode's stored credentials
    // without refreshing them, and only the TUI has storage to remember which ones to send.
    const keptFresh =
      client === undefined
        ? undefined
        : startKeepFresh({
            client,
            origin: new URL(config.apiBaseUrl).origin,
            owner,
            opencode: ctx.client,
            storage: ctx.storage,
            signal: controller.signal,
          })
    const notified = startNotifier({
      config,
      signal: controller.signal,
      toast: (toast, shown) => {
        ctx.ui.toast.show(toast)
        shareNews.notified(shown)
      },
      saved,
      save: (state) =>
        save((draft) => {
          draft.lastEventId = state.lastEventId
          draft.seenIds = state.seenIds
        }),
      fetch: fetchImpl,
    })
    stopped = Promise.all([notified, keptFresh]).then(() => {})
  }
  const stop = async () => {
    const stopping = stopRunning
    stopRunning = async () => {}
    await stopping()
  }

  // One step at a time, so two notifiers never share the saved state; a failed step, already
  // rejected to its own caller, must not block the next. The first start has no caller.
  let turn = start().catch(() => {})
  return {
    restart: () => (turn = turn.then(stop, stop).then(start)),
    stop: () => (turn = turn.then(stop, stop)),
  }
}

// A hash: OpenCode's storage gets no owner-only check like the settings file. The server is hashed
// in too, so the value never equals the server's own hash of the token.
function positionOwner({ apiBaseUrl, sessionToken }: Config): string {
  return createHash('sha256')
    .update(`${apiBaseUrl}\n${sessionToken ?? ''}`)
    .digest('hex')
}

/** The server half re-reads GET /v1/models in turn with its timer. */
function reloadModels(ctx: TuiContext): void {
  Promise.resolve()
    .then(() => ctx.client.rpc(SETTINGS_RPC).reload({}))
    .catch(() => {})
}

/** For a command that changed the settings; undefined when the server half did not answer. */
export async function applySettings(
  ctx: TuiContext,
  background: Background
): Promise<ReloadResult | undefined> {
  let answer: unknown
  try {
    answer = await ctx.client.rpc(SETTINGS_RPC).reload({})
  } catch {
    answer = undefined
  }
  await background.restart()
  return parseReloadResult(answer)
}

function parseReloadResult(answer: unknown): ReloadResult | undefined {
  if (!isRecord(answer)) return undefined
  const { status, models, reason } = answer
  if (
    (status !== 'ready' &&
      status !== 'no_key' &&
      status !== 'not_configured' &&
      status !== 'reload_failed' &&
      status !== 'refresh_failed') ||
    typeof models !== 'number' ||
    !Number.isInteger(models) ||
    models < 0 ||
    (reason !== undefined && typeof reason !== 'string')
  )
    return undefined
  return { status, models, ...(reason !== undefined && { reason }) }
}

export function setupCommands(
  ctx: TuiContext,
  env: Env,
  fetchImpl: typeof fetch,
  apply: Apply
): void {
  followTerminalWidth(() => ctx.renderer?.width)
  const ui = cancelFirst(ctx.ui)
  const settingsAfter =
    (open: () => Promise<typeof SETTINGS | undefined | void>) => async () => {
      if ((await open()) === SETTINGS)
        await openSettings({ ...ctx, ui }, env, fetchImpl, apply)
    }
  const run = (command: Command) =>
    settingsAfter(() => runCommand(ctx, env, fetchImpl, command, ui))
  const commands: SlashCommand[] = [
    {
      id: 'token-splitwise.borrow',
      title: 'Borrow: providers shared with you',
      slash: { name: 'borrow' },
      // So a share that just became usable is listed by the time the user looks for it.
      run: () => {
        reloadModels(ctx)
        return run(borrow)()
      },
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
      run: settingsAfter(() => openSplitwise(ctx, env, fetchImpl, ui)),
    },
    {
      id: 'token-splitwise.friends',
      title: 'Friends: requests, friends and groups',
      slash: { name: 'friends' },
      run: run(friends),
    },
  ]
  // "base" mode is inactive while the prompt has focus, so slash completion would miss the commands.
  ctx.keymap.layer(() => ({ mode: 'global', commands }))
}

// OpenCode's TUI confirm starts on its confirm button, so Enter would do the destructive thing.
// Its select starts on the first row (tui/src/ui/dialog-select.tsx), here Cancel.
function cancelFirst(ui: Ui): Ui {
  return {
    toast: ui.toast,
    dialog: {
      set: (options) => ui.dialog.set(options),
      alert: (options) => ui.dialog.alert(options),
      prompt: (options) => ui.dialog.prompt(options),
      select: (options) => ui.dialog.select(options),
      confirm: (options) =>
        options.danger === true
          ? ui.dialog.select({
              title: `${options.title}\n${options.message}`,
              options: [
                { title: options.label?.cancel ?? 'Cancel', value: false },
                { title: options.label?.confirm ?? 'Confirm', value: true },
              ],
            })
          : ui.dialog.confirm(options),
    },
  }
}

/** Never rejects: every failure becomes one error toast. Without a session it offers the settings. */
export async function runCommand(
  ctx: TuiContext,
  env: Env,
  fetchImpl: typeof fetch,
  command: Command,
  ui: Ui = ctx.ui
): Promise<typeof SETTINGS | undefined | void> {
  const connected = connect(ctx, env, fetchImpl)
  try {
    if (typeof connected === 'string')
      return await offerSettings(ui, connected, {
        title: 'Open settings',
        value: SETTINGS,
      })
    return await command(ui, connected.client, {
      origin: connected.origin,
      owner: connected.owner,
      opencode: ctx.client,
      storage: ctx.storage,
      reloadModels: () => reloadModels(ctx),
    })
  } catch (error) {
    toast(ui, failureMessage(error), 'error')
  }
}

/** Always opens: without a working session, its only item is Settings. */
export async function openSplitwise(
  ctx: TuiContext,
  env: Env,
  fetchImpl: typeof fetch,
  ui: Ui = ctx.ui
): Promise<typeof SETTINGS | undefined> {
  const connected = connect(ctx, env, fetchImpl)
  try {
    if (typeof connected === 'string')
      return await offerSettings(ui, 'Splitwise · Not set up yet')
    const problem = await sessionProblem(connected.client)
    if (problem !== undefined)
      return await offerSettings(ui, `Splitwise · ${problem}`)
    return await splitwise(ui, connected.client)
  } catch (error) {
    toast(ui, failureMessage(error), 'error')
    return undefined
  }
}

/** A client with a session, or the one line saying what is missing. */
function connect(
  ctx: TuiContext,
  env: Env,
  fetchImpl: typeof fetch
):
  | {
      readonly client: ApiClient
      readonly origin: string
      readonly owner: string
    }
  | string {
  const { loaded, notes } = loadTuiConfig(ctx, env)
  if (notes.length > 0) toast(ctx.ui, notes.join(' '), 'warning')
  if (loaded.status === 'not_configured')
    return `Token Splitwise is not set up: ${loaded.reason}.`
  const { config } = loaded
  if (config.sessionToken === undefined) return MISSING_SESSION_MESSAGE
  return {
    client: createApiClient(config, serverFetch(config.apiBaseUrl, fetchImpl)),
    origin: new URL(config.apiBaseUrl).origin,
    owner: positionOwner(config),
  }
}

async function sessionProblem(client: ApiClient): Promise<string | undefined> {
  try {
    await unwrap(client.GET('/me'))
    return undefined
  } catch (error) {
    return error instanceof ApiError && error.status === 401
      ? 'Your session expired or was revoked.'
      : failureMessage(error)
  }
}

function offerSettings(
  ui: Ui,
  title: string,
  option: SelectOption<typeof SETTINGS> = SETTINGS_OPTION
): Promise<typeof SETTINGS | undefined> {
  return ui.dialog.select({ title, options: [option], current: SETTINGS })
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

/** The server half's console warnings reach no screen in OpenCode 2.4.1, so the TUI checks the key. */
export async function checkProxyKey(
  ui: Ui,
  { proxyBaseUrl, apiKey, sessionToken }: Config,
  fetchImpl: typeof fetch
): Promise<void> {
  if (apiKey === undefined) {
    // Info, not a warning: a lender who never borrows needs no key.
    if (sessionToken !== undefined) toast(ui, MISSING_KEY_MESSAGE, 'info')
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
    message = `Token Splitwise couldn't reach ${new URL(proxyBaseUrl).origin}. Check the server in /splitwise → Settings and that it is running.`
  }
  if (message !== undefined) toast(ui, message, 'warning')
}
