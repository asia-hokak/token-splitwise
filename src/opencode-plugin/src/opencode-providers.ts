import { type ApiClient, type components, unwrap } from '@token-splitwise/sdk'
import { MAX_MODEL_ID_LENGTH } from './borrow'
import { CommandError, failureMessage } from './errors'
import { count, info, isRecord, plain, selectWide, success } from './format'
import { PROVIDER_ID } from './server'
import type { CommandContext, Ui } from './tui'

type Provider = components['schemas']['Provider']
type ProviderKind = components['schemas']['ProviderKind']

const MAX_MODELS = 100
const MAX_NAME_CHARS = 64
const COMPATIBLE_PACKAGE = '@opencode/ai/providers/openai-compatible'
// The server ignores base_url for these kinds, so a key OpenCode sends elsewhere stays out.
const OFFICIAL_BASE_URL: Partial<Record<ProviderKind, string>> = {
  anthropic: 'https://api.anthropic.com/v1',
  openai: 'https://api.openai.com/v1',
}
const CONTINUE = Symbol('continue')
const READY = 'Ready to share'
const NOT_SHARED = 'Not shared from OpenCode'
const ENV_NOTE = 'add them on the dashboard'

/** One OpenCode provider as the server would register it; `reason` says why it cannot be. */
interface Candidate {
  readonly name: string
  readonly kind: ProviderKind
  readonly baseUrl?: string
  readonly models: readonly string[]
  readonly offered: number
  readonly key?: string
  readonly reason?: string
}

interface Stored {
  readonly type: string
  readonly key?: string
}

/** Registers one of the user's OpenCode API keys, or picks its registered twin. */
export async function fromOpenCode(
  ui: Ui,
  client: ApiClient,
  { origin, opencode }: CommandContext,
  registered: readonly Provider[]
): Promise<Provider | undefined> {
  let lists: [unknown, unknown, unknown]
  try {
    lists = await Promise.all([
      opencode.credential.list(),
      opencode.provider.list(),
      opencode.model.list(),
    ])
  } catch {
    throw new CommandError(
      'OpenCode did not list its providers. Add the provider on the dashboard instead.'
    )
  }
  const rows = candidates(...lists)
  if (!rows.some((row) => row.reason === undefined)) {
    info(
      ui,
      'Nothing to share from OpenCode',
      `OpenCode has no API key the server can use. Subscription logins are not shared yet; env var keys: ${ENV_NOTE}.`
    )
    return undefined
  }
  const picked = await pickRow(ui, rows)
  if (picked === undefined) return undefined
  const twin = registered.find(
    (provider) =>
      provider.kind === picked.kind &&
      provider.display_name === picked.name &&
      trimSlash(provider.base_url) === trimSlash(picked.baseUrl)
  )
  if (twin !== undefined) {
    const where = [twin.kind, ...(twin.base_url ? [twin.base_url] : [])]
    const use = await ui.dialog.confirm({
      title: 'Already registered',
      message: `${plain(twin.display_name)} (${plain(where.join(', '))}) is already on ${origin}. Use the existing one?`,
      label: { confirm: 'Use existing' },
    })
    return use === true ? twin : undefined
  }
  return register(ui, client, origin, picked)
}

// OpenCode 2.4.4 hides a disabled option, so the rows that cannot be shared stay selectable
// under their own heading and only explain themselves.
async function pickRow(
  ui: Ui,
  rows: readonly Candidate[]
): Promise<Candidate | undefined> {
  for (;;) {
    // An index, so the key never travels with the options OpenCode renders.
    const index = await selectWide(ui, {
      title: 'Share which OpenCode provider?',
      options: [
        ...rows.map((row, at) => ({
          title: plain(row.name),
          value: at,
          description: row.reason ?? summary(row),
          category: row.reason === undefined ? READY : NOT_SHARED,
        })),
        {
          title: 'Env var keys',
          value: -1,
          description: ENV_NOTE,
          category: NOT_SHARED,
        },
      ],
    })
    if (index === undefined) return undefined
    const row = rows[index]
    if (row !== undefined && row.reason === undefined) return row
    info(
      ui,
      row === undefined ? 'Env var keys' : plain(row.name),
      `Not shared from OpenCode: ${row?.reason ?? ENV_NOTE}.`
    )
  }
}

async function register(
  ui: Ui,
  client: ApiClient,
  origin: string,
  row: Candidate
): Promise<Provider | undefined> {
  const models = await pickModels(ui, row)
  if (models === undefined) return undefined
  const name = plain(row.name)
  const confirming = ui.dialog.confirm({
    title: `Register ${name}?`,
    message: [
      `${name} · ${row.kind} · ${count(models.length, 'model')}`,
      `Base URL: ${plain(row.baseUrl, 'the official API')}`,
      'Visibility: private',
      `Your API key will be stored encrypted on ${origin}.`,
    ].join('\n'),
    label: { confirm: 'Register' },
  })
  // Opens synchronously, as in selectWide; the default width breaks a URL mid-line.
  ui.dialog.set({ size: 'large' })
  const confirmed = await confirming
  if (confirmed !== true || row.key === undefined) return undefined
  let created: Provider
  try {
    created = await unwrap(
      client.POST('/providers', {
        body: {
          kind: row.kind,
          display_name: row.name,
          ...(row.baseUrl !== undefined && { base_url: row.baseUrl }),
          credential: row.key,
          models,
          visibility: 'private',
        },
      })
    )
  } catch (error) {
    throw new CommandError(
      failureMessage(error).replaceAll(row.key, '[your API key]')
    )
  }
  success(
    ui,
    'Provider registered',
    `${name} is on ${origin} with ${count(models.length, 'model')}.`
  )
  return created
}

async function pickModels(
  ui: Ui,
  row: Candidate
): Promise<string[] | undefined> {
  const chosen = new Set(row.models)
  const left = row.offered - row.models.length
  let current: string | undefined
  for (;;) {
    const picked = await ui.dialog.select<string | typeof CONTINUE>({
      title: `Models to share from ${plain(row.name)} (${chosen.size} of ${row.models.length}${
        left > 0 ? `; ${left} more not offered` : ''
      })`,
      ...(current !== undefined && { current }),
      options: [
        {
          title: 'Continue',
          value: CONTINUE,
          description: 'Untick models to keep them out',
          ...(chosen.size === 0 && { disabled: true }),
        },
        ...row.models.map((id) => ({
          title: `${chosen.has(id) ? '[x]' : '[ ]'} ${plain(id)}`,
          value: id,
        })),
      ],
    })
    if (picked === undefined) return undefined
    if (picked === CONTINUE) return row.models.filter((id) => chosen.has(id))
    if (!chosen.delete(picked)) chosen.add(picked)
    current = picked
  }
}

// OpenCode's answers are parsed field by field: anything malformed is left out.
function candidates(
  credentials: unknown,
  providers: unknown,
  models: unknown
): Candidate[] {
  const stored = new Map<string, Stored>()
  for (const credential of records(credentials)) {
    const integration = text(credential.integrationID)
    const value = isRecord(credential.value) ? credential.value : {}
    const type = text(value.type)
    if (integration === undefined || credential.active !== true) continue
    if (type !== undefined)
      stored.set(integration, { type, key: text(value.key) })
  }
  const modelList = records(models)
  const rows = records(providers).flatMap((provider) => {
    const id = text(provider.id)
    const kind = kindOf(provider)
    if (id === undefined || id === PROVIDER_ID || kind === undefined) return []
    const settings = isRecord(provider.settings) ? provider.settings : {}
    const baseUrl = text(settings.baseURL)
    const credential = stored.get(text(provider.integrationID) ?? id)
    const key = credential
      ? credential.type === 'key'
        ? credential.key
        : undefined
      : text(settings.apiKey)
    const ids = chatModels(modelList, id)
    const row = {
      name: Array.from(plain(provider.name, id))
        .slice(0, MAX_NAME_CHARS)
        .join(''),
      kind,
      ...(kind === 'openai_compatible' && baseUrl !== undefined && { baseUrl }),
      models: ids.slice(0, MAX_MODELS),
      offered: ids.length,
      ...(key !== undefined && { key }),
    }
    const reason =
      credential !== undefined && credential.type !== 'key'
        ? 'subscription login: not shared yet'
        : kind === 'openai_compatible' && !isHttps(baseUrl)
          ? 'needs an https base URL'
          : kind !== 'openai_compatible' &&
              baseUrl !== undefined &&
              trimSlash(baseUrl) !== OFFICIAL_BASE_URL[kind]
            ? 'uses a custom base URL'
            : key === undefined
              ? 'no API key found'
              : ids.length === 0
                ? 'no chat models'
                : undefined
    return [{ ...row, ...(reason !== undefined && { reason }) }]
  })
  return [
    ...rows.filter((row) => row.reason === undefined),
    ...rows.filter((row) => row.reason !== undefined),
  ]
}

function kindOf(provider: Record<string, unknown>): ProviderKind | undefined {
  const integration = text(provider.integrationID)
  if (integration === 'anthropic' && provider.id === 'anthropic')
    return 'anthropic'
  if (integration === 'openai' && provider.id === 'openai') return 'openai'
  // A provider from the user's own config has no integration.
  if (integration === undefined && provider.package === COMPATIBLE_PACKAGE)
    return 'openai_compatible'
  return undefined
}

// The API model id, not OpenCode's alias, since the server sends it upstream.
function chatModels(
  models: readonly Record<string, unknown>[],
  providerID: string
): string[] {
  const ids = models
    .filter(
      (model) =>
        model.providerID === providerID &&
        model.enabled !== false &&
        (model.type ?? 'chat') === 'chat'
    )
    .map((model) => text(model.modelID) ?? text(model.id))
    .filter(
      (id): id is string =>
        id !== undefined &&
        id.trim() !== '' &&
        [...id].length <= MAX_MODEL_ID_LENGTH
    )
  return [...new Set(ids)]
}

function summary(row: Candidate): string {
  const host =
    row.baseUrl === undefined ? [] : [plain(new URL(row.baseUrl).host)]
  return [row.kind, ...host, count(row.models.length, 'model')].join(' · ')
}

function records(answer: unknown): Record<string, unknown>[] {
  const list = isRecord(answer) ? answer.data : answer
  return Array.isArray(list) ? list.filter(isRecord) : []
}

function text(value: unknown): string | undefined {
  return typeof value === 'string' && value !== '' ? value : undefined
}

function isHttps(url: string | undefined): boolean {
  return (
    url !== undefined && URL.canParse(url) && new URL(url).protocol === 'https:'
  )
}

function trimSlash(url: string | undefined): string {
  return (url ?? '').replace(/\/+$/, '')
}
