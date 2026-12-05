import { type Env, loadConfig } from './config'
import { isRecord, plain } from './format'
import { type Feed, type GuiToast, createFeed, sharedFeed } from './gui-feed'
import { type FlowReply, createFlows } from './gui-flows'
import { readSettings } from './settings-file'
import { themeReporter } from './theme-sync'

export const PROVIDER_ID = 'token-splitwise'
export const MAX_MODELS = 200
export const MODELS_REFRESH_MS = 30_000
export const MAX_PROMPT_LENGTH = 1000
const MODELS_TIMEOUT_MS = 5_000
// No "#": OpenCode parses `provider/model#variant`, so a "#" would split the id.
const MODEL_ID = /^[A-Za-z0-9][A-Za-z0-9._:@/-]{0,255}$/

// Hand-typed slice of @opencode/plugin 2.4.1 (Context, ProviderEditor.add, provider.reload) and
// @opencode/schema (Provider.Info, Model.Info): the real package would pull effect and the AI SDK
// into devDeps.
export interface ProviderInfo {
  id: string
  name: string
  activation: 'enabled'
  package: string
  settings: { baseURL: string; apiKey: string; provider: string }
}

export interface ModelInfo {
  id: string
  modelID: string
  providerID: string
  name: string
  capabilities: { tools: boolean; input: string[]; output: string[] }
  variants: never[]
  time: { released: number }
  cost: never[]
  status: 'active'
  enabled: boolean
  limit: { context: number; output: number }
}

export interface ProviderEditor {
  add(input: { info: ProviderInfo; models: readonly ModelInfo[] }): void
}

export interface PluginContext {
  readonly options: Readonly<Record<string, unknown>>
  readonly provider: {
    transform(callback: (editor: ProviderEditor) => void): Promise<unknown>
    reload(): Promise<void>
  }
  readonly rpc: {
    register(
      definition: typeof SETTINGS_RPC,
      handlers: {
        reload(): Promise<ReloadResult>
        theme(input: unknown): Promise<Record<string, never>>
        toasts(input: unknown): Promise<ReturnType<Feed['pull']>>
        dashboard(input: unknown): Promise<{ url?: string }>
        flowStart(input: unknown): Promise<FlowReply>
        flowAnswer(input: unknown): Promise<FlowReply>
        flowCancel(input: unknown): Promise<Record<string, never>>
      }
    ): Promise<{
      readonly events: { emit(name: 'toast', data: GuiToast): Promise<void> }
    }>
  }
}

export interface ReloadResult {
  readonly status:
    'ready' | 'no_key' | 'not_configured' | 'reload_failed' | 'refresh_failed'
  readonly models: number
  readonly reason?: string
}

// The TUI half calls reload after saving settings. The desktop app's window (src/gui.cjs) calls
// theme, reads toasts, asks for the dashboard URL and steps through the commands' dialogs
// (gui-flows.ts), so that only this process holds the session token.
export const SETTINGS_RPC = {
  id: PROVIDER_ID,
  methods: {
    reload: {
      input: { type: 'object', additionalProperties: false },
      output: {
        type: 'object',
        properties: {
          status: {
            type: 'string',
            enum: [
              'ready',
              'no_key',
              'not_configured',
              'reload_failed',
              'refresh_failed',
            ],
          },
          models: { type: 'integer', minimum: 0 },
          reason: { type: 'string' },
        },
        required: ['status', 'models'],
        additionalProperties: false,
      },
    },
    theme: {
      input: { type: 'object' },
      output: { type: 'object', additionalProperties: false },
    },
    toasts: {
      input: {
        type: 'object',
        properties: { after: { type: 'integer', minimum: 0 } },
        additionalProperties: false,
      },
      output: { type: 'object' },
    },
    dashboard: {
      input: { type: 'object', additionalProperties: false },
      output: {
        type: 'object',
        properties: { url: { type: 'string' } },
        additionalProperties: false,
      },
    },
    flowStart: {
      input: {
        type: 'object',
        properties: {
          command: {
            type: 'string',
            enum: ['borrow', 'lend', 'splitwise', 'friends'],
          },
        },
        required: ['command'],
        additionalProperties: false,
      },
      output: { type: 'object' },
    },
    flowAnswer: {
      input: {
        type: 'object',
        properties: {
          flow: { type: 'string', minLength: 1, maxLength: 36 },
          seq: { type: 'integer', minimum: 1 },
          answer: {
            anyOf: [
              { type: 'integer', minimum: 0 },
              { type: 'boolean' },
              { type: 'string', maxLength: MAX_PROMPT_LENGTH },
              { type: 'null' },
            ],
          },
        },
        required: ['flow', 'seq', 'answer'],
        additionalProperties: false,
      },
      output: { type: 'object' },
    },
    flowCancel: {
      input: {
        type: 'object',
        properties: { flow: { type: 'string', minLength: 1, maxLength: 36 } },
        required: ['flow'],
        additionalProperties: false,
      },
      output: { type: 'object', additionalProperties: false },
    },
  },
  events: { toast: { schema: { type: 'object' } } },
} as const

interface Target {
  readonly proxyBaseUrl: string
  readonly apiKey: string
}

interface Capabilities {
  readonly tools: boolean
  readonly image_input: boolean
  readonly context_tokens: number
  readonly max_output_tokens: number
}

// Same defaults as Model.Info.default in @opencode/schema, for what the server does not know.
const DEFAULT_CAPABILITIES: Capabilities = {
  tools: true,
  image_input: true,
  context_tokens: 200_000,
  max_output_tokens: 32_000,
}

interface ListedModel {
  readonly id: string
  readonly name: string
  readonly capabilities: Capabilities
}

type ModelList =
  | {
      readonly ok: true
      readonly models: readonly ListedModel[]
      readonly skipped: number
    }
  | { readonly ok: false; readonly reason: string }

export default {
  id: PROVIDER_ID,
  setup: (ctx: PluginContext) =>
    setupProvider(
      ctx,
      process.env,
      fetch,
      MODELS_REFRESH_MS,
      sharedFeed(fetch)
    ),
}

const NO_KEY =
  'no API key is set (add one in /splitwise → Settings); the Token Splitwise provider was not added'
const RELOAD_FAILED =
  'reloading the model list failed; retrying at the next refresh'

/**
 * Re-reads the settings at every refresh and on the reload RPC. A failed GET /v1/models adds a
 * new key's provider without models; a failed refresh keeps the current list.
 */
export async function setupProvider(
  ctx: PluginContext,
  env: Env,
  fetchImpl: typeof fetch,
  refreshMs = MODELS_REFRESH_MS,
  feed: Feed = createFeed(fetchImpl)
): Promise<() => void> {
  let target: Target | undefined
  let current: readonly ListedModel[] = []
  let registered = false
  let stopped = false
  let warned = new Set<string>()

  const sync = async (): Promise<ReloadResult> => {
    const { settings, problem } = readSettings(env)
    const loaded = loadConfig(ctx.options, env, settings)
    const notes = [problem]
    let next: Target | undefined
    let models: readonly ListedModel[] = []
    let result: ReloadResult
    if (loaded.status === 'not_configured') {
      notes.push(`not configured: ${loaded.reason}`)
      result = { status: 'not_configured', models: 0, reason: loaded.reason }
    } else if (loaded.config.apiKey === undefined) {
      notes.push(loaded.notice, NO_KEY)
      result = { status: 'no_key', models: 0, reason: NO_KEY }
    } else {
      notes.push(loaded.notice)
      const { proxyBaseUrl, apiKey } = loaded.config
      next = { proxyBaseUrl, apiKey }
      const isNew = !sameTarget(target, next)
      const list = await fetchModelList(proxyBaseUrl, apiKey, fetchImpl)
      if (list.ok) {
        models = list.models
        if (isNew && list.skipped > 0)
          notes.push(
            `ignored ${list.skipped} model entries from GET /v1/models (invalid id, duplicate or over ${MAX_MODELS})`
          )
      } else {
        models = isNew ? [] : current
        if (isNew)
          notes.push(`${list.reason}; the provider was added without models`)
      }
      result =
        !list.ok && !isNew
          ? {
              status: 'refresh_failed',
              models: models.length,
              reason: list.reason,
            }
          : {
              status: 'ready',
              models: models.length,
              ...(!list.ok && { reason: list.reason }),
            }
    }
    if (stopped) return result
    const shown = new Set(notes.filter((note) => note !== undefined))
    for (const note of shown) if (!warned.has(note)) warn(note)
    warned = shown
    feed.update(loaded.status === 'configured' ? loaded.config : undefined, [
      ...shown,
    ])
    if (sameTarget(target, next) && sameModels(models, current)) return result
    const [previousTarget, previousModels] = [target, current]
    target = next
    current = models
    if (!registered) return result
    try {
      await ctx.provider.reload()
    } catch {
      target = previousTarget
      current = previousModels
      warn(RELOAD_FAILED)
      return { status: 'reload_failed', models: previousModels.length }
    }
    return result
  }

  // The timer and the RPC must not interleave their reads and reloads.
  let queue: Promise<unknown> = Promise.resolve()
  const syncInTurn = () => {
    const run = queue.then(sync, sync)
    queue = run
    return run
  }

  const started = (async () => {
    await syncInTurn()
    await ctx.provider.transform((editor) => {
      if (target === undefined) return
      editor.add({
        info: {
          id: PROVIDER_ID,
          name: 'Token Splitwise',
          activation: 'enabled',
          package: '@opencode/ai/providers/openai-compatible',
          settings: {
            baseURL: target.proxyBaseUrl,
            apiKey: target.apiKey,
            provider: PROVIDER_ID,
          },
        },
        models: current.map(toModelInfo),
      })
    })
    registered = true
  })()
  // Awaited below; this only keeps a failure there from counting as unhandled meanwhile.
  started.catch(() => {})

  // OpenCode 2.4.1 serves RPC before setup settles, so register before the first GET /v1/models.
  // Only reload needs the provider added; the other handlers read the settings themselves.
  let emit: ((toast: GuiToast) => Promise<void>) | undefined
  // A flow may have changed what this user can borrow; the window shows it without the timer.
  const flows = createFlows(ctx.options, env, fetchImpl, {
    onEnd: () => {
      if (!stopped) started.then(syncInTurn).catch(() => {})
    },
  })
  try {
    const registration = await ctx.rpc.register(SETTINGS_RPC, {
      reload: () => started.then(syncInTurn),
      theme: themeReporter(() => {
        const loaded = loadConfig(ctx.options, env, readSettings(env).settings)
        return loaded.status === 'configured' ? loaded.config : undefined
      }, fetchImpl),
      toasts: async (input) => feed.pull(input),
      dashboard: async () => {
        // The URL alone: a refused key must not hide the dashboard, where a new one is made.
        const loaded = loadConfig(
          ctx.options,
          { TOKEN_SPLITWISE_URL: env.TOKEN_SPLITWISE_URL },
          { url: readSettings(env).settings.url }
        )
        return loaded.status === 'configured'
          ? { url: `${new URL(loaded.config.apiBaseUrl).origin}/` }
          : {}
      },
      flowStart: (input) => flows.start(input),
      flowAnswer: (input) => flows.answer(input),
      flowCancel: (input) => flows.cancel(input),
    })
    emit = (toast) => registration.events.emit('toast', toast)
  } catch {
    warn(
      'could not register the settings reload; restart OpenCode after changing settings'
    )
  }
  await started

  let timer: ReturnType<typeof setTimeout> | undefined
  const refresh = async () => {
    await syncInTurn().catch(() => {})
    if (!stopped) timer = setTimeout(refresh, refreshMs)
  }
  timer = setTimeout(refresh, refreshMs)
  const detach = feed.attach(emit)
  return () => {
    stopped = true
    clearTimeout(timer)
    detach()
    flows.close()
  }
}

function sameTarget(a: Target | undefined, b: Target | undefined): boolean {
  return a?.proxyBaseUrl === b?.proxyBaseUrl && a?.apiKey === b?.apiKey
}

// Both lists come from parseModelList, so equal models serialise with the same key order.
function sameModels(
  a: readonly ListedModel[],
  b: readonly ListedModel[]
): boolean {
  return JSON.stringify(a) === JSON.stringify(b)
}

async function fetchModelList(
  proxyBaseUrl: string,
  apiKey: string,
  fetchImpl: typeof fetch
): Promise<ModelList> {
  let response: Response
  try {
    response = await fetchImpl(`${proxyBaseUrl}/models`, {
      headers: {
        Authorization: `Bearer ${apiKey}`,
        Accept: 'application/json',
      },
      // A redirect could carry the key to another origin.
      redirect: 'error',
      signal: AbortSignal.timeout(MODELS_TIMEOUT_MS),
    })
  } catch (error) {
    const timedOut = error instanceof Error && error.name === 'TimeoutError'
    return {
      ok: false,
      reason: timedOut
        ? `GET /v1/models timed out after ${MODELS_TIMEOUT_MS / 1000}s`
        : 'GET /v1/models failed: the server could not be reached',
    }
  }
  if (!response.ok) {
    const hint =
      response.status === 401
        ? ' (check the API key in /splitwise → Settings)'
        : ''
    return {
      ok: false,
      reason: `GET /v1/models returned HTTP ${response.status}${hint}`,
    }
  }
  let body: unknown
  try {
    body = await response.json()
  } catch {
    return {
      ok: false,
      reason: 'GET /v1/models returned a body that is not JSON',
    }
  }
  return parseModelList(body)
}

export function parseModelList(body: unknown): ModelList {
  if (!isRecord(body) || body.object !== 'list' || !Array.isArray(body.data)) {
    return { ok: false, reason: 'GET /v1/models returned an unexpected body' }
  }
  const models = new Map<string, ListedModel>()
  for (const item of body.data) {
    if (models.size === MAX_MODELS) break
    if (
      isRecord(item) &&
      typeof item.id === 'string' &&
      MODEL_ID.test(item.id) &&
      !models.has(item.id)
    )
      models.set(item.id, {
        id: item.id,
        name: modelName(item, item.id),
        capabilities: modelCapabilities(item.capabilities),
      })
  }
  return {
    ok: true,
    models: [...models.values()],
    skipped: body.data.length - models.size,
  }
}

// Bounds follow the database: provider display names <= 64 chars, handles <= 32.
export function modelName(item: Record<string, unknown>, id: string): string {
  const provider = plain(item.provider_display_name, '', 64)
  const model = id.slice(id.indexOf('/') + 1)
  if (provider === '' || model === '' || typeof item.own !== 'boolean')
    return id
  if (item.own) return `${model} · Your ${provider}`
  const owner = plain(item.owned_by, '', 32)
  return owner === '' ? id : `${model} · ${owner}'s ${provider}`
}

function modelCapabilities(value: unknown): Capabilities {
  const given = isRecord(value) ? value : {}
  const flag = (key: 'tools' | 'image_input') => {
    const field = given[key]
    return typeof field === 'boolean' ? field : DEFAULT_CAPABILITIES[key]
  }
  const count = (key: 'context_tokens' | 'max_output_tokens') => {
    const field = given[key]
    return typeof field === 'number' && Number.isSafeInteger(field) && field > 0
      ? field
      : DEFAULT_CAPABILITIES[key]
  }
  return {
    tools: flag('tools'),
    image_input: flag('image_input'),
    context_tokens: count('context_tokens'),
    max_output_tokens: count('max_output_tokens'),
  }
}

function toModelInfo({ id, name, capabilities }: ListedModel): ModelInfo {
  return {
    id,
    modelID: id,
    providerID: PROVIDER_ID,
    name,
    capabilities: {
      tools: capabilities.tools,
      input: capabilities.image_input ? ['text', 'image'] : ['text'],
      output: ['text'],
    },
    variants: [],
    time: { released: 0 },
    cost: [],
    status: 'active',
    enabled: true,
    limit: {
      context: capabilities.context_tokens,
      output: capabilities.max_output_tokens,
    },
  }
}

function warn(message: string): void {
  console.warn(`[token-splitwise] ${message}`)
}
