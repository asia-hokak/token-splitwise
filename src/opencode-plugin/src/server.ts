import { type Env, loadConfig } from './config'
import {
  BORROWED_PROVIDER_ID,
  MODELS_REFRESH_MS,
  PROVIDER_ID,
  PROVIDER_IDS,
  RESPONSES_PACKAGE,
  type ReloadResult,
  SETTINGS_RPC,
} from './constants'
import { type Twin, isRecord, modelName, twinLabels } from './format'
import { type Feed, type GuiToast, createFeed, sharedFeed } from './gui-feed'
import { FlowRefused, type FlowReply, createFlows } from './gui-flows'
import { reloadOnShareNews } from './models-reload'
import { readSettings } from './settings-file'
import { themeReporter } from './theme-sync'

export const MAX_MODELS = 200
const MODELS_TIMEOUT_MS = 5_000
// No "#": OpenCode parses `provider/model#variant`, so a "#" would split the id.
const MODEL_ID = /^[A-Za-z0-9][A-Za-z0-9._:@/-]{0,255}$/

// Hand-typed slice of @opencode/plugin 2.4.1 (Context, ProviderEditor.add, provider.reload,
// session.hook) and @opencode/schema (Provider.Info, Model.Info): the real package would pull
// effect and the AI SDK into devDeps.
export interface ProviderInfo {
  id: string
  name: string
  activation: 'enabled'
  package: string
  // No apiKey: OpenCode serves provider and model settings to every client (GET /api/provider, /api/model).
  settings: { baseURL: string; provider: string }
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
  // Overrides the provider's package for this model (OpenCode 2.4.4 core/src/model.ts).
  package?: string
  settings?: { apiKey: false }
}

export interface ProviderEditor {
  add(input: { info: ProviderInfo; models: readonly ModelInfo[] }): void
}

/** OpenCode aborts `signal` when the caller goes away; `error` builds a declared error to throw. */
export interface RpcCall {
  readonly signal: AbortSignal
  error(type: 'refused', message: string, data: null): unknown
}

export interface PluginContext {
  readonly options: Readonly<Record<string, unknown>>
  readonly session: {
    hook(
      name: 'model.request',
      callback: (event: { headers: Record<string, string> }) => void,
      options: { providerID: string }
    ): Promise<{ dispose(): Promise<void> }>
  }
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
        flowStart(input: unknown, call?: RpcCall): Promise<FlowReply>
        flowAnswer(input: unknown, call?: RpcCall): Promise<FlowReply>
        flowCancel(input: unknown): Promise<Record<string, never>>
      }
    ): Promise<{
      readonly events: { emit(name: 'toast', data: GuiToast): Promise<void> }
    }>
  }
}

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
  readonly responses?: true
  readonly borrowed?: true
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
  let authorizing: Promise<unknown> | undefined

  // Registered once, when a key first appears; it reads the live target, so a changed key
  // needs no provider reload and a removed one sends nothing.
  const authorize = () => {
    const sign = (event: { headers: Record<string, string> }) => {
      if (target !== undefined)
        event.headers.authorization = `Bearer ${target.apiKey}`
    }
    authorizing ??= Promise.all(
      PROVIDER_IDS.map((providerID) =>
        ctx.session.hook('model.request', sign, { providerID })
      )
    ).catch((error: unknown) => {
      authorizing = undefined
      throw error
    })
    return authorizing
  }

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
    const unchanged =
      target?.proxyBaseUrl === next?.proxyBaseUrl && sameModels(models, current)
    const [previousTarget, previousModels] = [target, current]
    target = next
    current = models
    if (!registered || unchanged) return result
    try {
      if (target !== undefined) await authorize()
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
    if (target !== undefined) await authorize()
    await ctx.provider.transform((editor) => {
      if (target === undefined) return
      const baseURL = target.proxyBaseUrl
      const info = (id: string, name: string): ProviderInfo => ({
        id,
        name,
        activation: 'enabled',
        package: '@opencode/ai/providers/openai-compatible',
        settings: { baseURL, provider: id },
      })
      editor.add({
        info: info(PROVIDER_ID, 'Token Splitwise'),
        models: current.filter((model) => !model.borrowed).map(toModelInfo),
      })
      const borrowed = current.filter((model) => model.borrowed)
      if (borrowed.length > 0)
        editor.add({
          info: info(BORROWED_PROVIDER_ID, 'Borrowed (Token Splitwise)'),
          models: borrowed.map(toModelInfo),
        })
    })
    registered = true
  })()
  // Awaited below; this only keeps a failure there from counting as unhandled meanwhile.
  started.catch(() => {})

  // OpenCode 2.4.1 serves RPC before setup settles, so register before the first GET /v1/models.
  // Only reload needs the provider added; the other handlers read the settings themselves.
  let emit: ((toast: GuiToast) => Promise<void>) | undefined
  // A flow or a notification may have changed what this user can borrow; show it without the timer.
  const reloadModels = () => {
    if (!stopped) started.then(syncInTurn).catch(() => {})
  }
  const shareNews = reloadOnShareNews(reloadModels)
  const flows = createFlows(ctx.options, env, fetchImpl, {
    onEnd: reloadModels,
    onLateToast: (toast) => feed.show(toast),
    reloadModels,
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
      flowStart: (input, call) =>
        refusing(flows.start(input, call?.signal), call),
      flowAnswer: (input, call) =>
        refusing(flows.answer(input, call?.signal), call),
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
  const detach = feed.attach(emit, shareNews.notified)
  return () => {
    stopped = true
    clearTimeout(timer)
    shareNews.stop()
    detach()
    flows.close()
  }
}

// OpenCode answers any other throw as rpc.internal, so a refusal must go through the factory.
function refusing<Reply>(
  reply: Promise<Reply>,
  call: RpcCall | undefined
): Promise<Reply> {
  return reply.catch((error: unknown) => {
    throw error instanceof FlowRefused && call !== undefined
      ? call.error('refused', error.message, null)
      : error
  })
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
  // Two shares of one owner's provider give a model the same name; their terms tell them apart.
  const twins = new Map<
    string,
    { item: Record<string, unknown>; modelId: string; twin: Twin }[]
  >()
  for (const item of body.data) {
    if (models.size === MAX_MODELS) break
    if (
      !isRecord(item) ||
      typeof item.id !== 'string' ||
      !MODEL_ID.test(item.id) ||
      models.has(item.id)
    )
      continue
    const name = modelName(item, item.id)
    models.set(item.id, {
      id: item.id,
      name,
      capabilities: modelCapabilities(item.capabilities),
      ...(item.api === 'responses' && { responses: true }),
      ...(item.own === false && { borrowed: true }),
    })
    if (item.own === false && item.id.includes('/') && name !== item.id)
      twins.set(name, [
        ...(twins.get(name) ?? []),
        { item, modelId: item.id, twin: listedTwin(item, item.id) },
      ])
  }
  for (const group of twins.values()) {
    const labels = twinLabels(group.map(({ twin }) => twin))
    for (const { item, modelId, twin } of group) {
      const model = models.get(modelId)
      const label = labels.get(twin.id)
      if (model !== undefined && label !== undefined)
        models.set(modelId, { ...model, name: modelName(item, modelId, label) })
    }
  }
  return {
    ok: true,
    models: [...models.values()],
    skipped: body.data.length - models.size,
  }
}

function listedTwin(item: Record<string, unknown>, modelId: string): Twin {
  const id = modelId.slice(0, modelId.indexOf('/'))
  if (typeof item.ends_at !== 'string') return { id }
  const limit = item.usd_limit
  const usdLimit =
    isRecord(limit) &&
    typeof limit.amount === 'string' &&
    limit.currency === 'USD'
      ? { amount: limit.amount, currency: 'USD' as const }
      : undefined
  return {
    id,
    terms: { ends_at: item.ends_at, ...(usdLimit && { usd_limit: usdLimit }) },
  }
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

function toModelInfo({
  id,
  name,
  capabilities,
  responses,
  borrowed,
}: ListedModel): ModelInfo {
  return {
    id,
    modelID: id,
    providerID: borrowed ? BORROWED_PROVIDER_ID : PROVIDER_ID,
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
    ...(responses && {
      package: RESPONSES_PACKAGE,
      // OpenCode 2.4.4 lifts a keyless provider's auth only for the packages it lists
      // (core/src/model-resolver.ts), not this one; without `false` it refuses to send, and
      // the model.request hook never gets to set the key.
      settings: { apiKey: false },
    }),
  }
}

function warn(message: string): void {
  console.warn(`[token-splitwise] ${message}`)
}
