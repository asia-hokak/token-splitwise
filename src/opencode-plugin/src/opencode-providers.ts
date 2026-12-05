import { type ApiClient, type components, unwrap } from '@token-splitwise/sdk'
import { MAX_MODEL_ID_LENGTH } from './borrow'
import { PROVIDER_ID } from './constants'
import { CommandError, failureMessage } from './errors'
import { count, info, isRecord, plain, selectWide, success } from './format'
import { type Login, rememberLogin } from './keep-fresh'
import type { CommandContext, Ui } from './tui'

type Provider = components['schemas']['Provider']
type ProviderKind = components['schemas']['ProviderKind']
type WireApi = components['schemas']['WireApi']

const MAX_MODELS = 100
const MAX_NAME_CHARS = 64
const COMPATIBLE_PACKAGE = '@opencode/ai/providers/openai-compatible'
// The server ignores base_url for these kinds, so a key OpenCode sends elsewhere stays out.
const OFFICIAL_BASE_URL: Partial<Record<ProviderKind, string>> = {
  anthropic: 'https://api.anthropic.com/v1',
  openai: 'https://api.openai.com/v1',
}
const COPILOT_BASE_URL = 'https://api.githubcopilot.com'
const CODEX_METHODS = new Set(['chatgpt-browser', 'chatgpt-headless'])
const MAX_ACCOUNT_ID_CHARS = 256
// The package OpenCode serves a Go or Copilot model through names its API; Google's has no
// wire API on the server.
const WIRE_APIS = new Map<unknown, WireApi>([
  [COMPATIBLE_PACKAGE, 'chat_completions'],
  ['@opencode/ai/providers/openai/responses', 'responses'],
  ['@opencode/ai/providers/openai-compatible-responses', 'responses'],
  ['@opencode/ai/providers/anthropic', 'anthropic_messages'],
])
const SUBSCRIPTION_NOTE = [
  'Your subscription login will be shared.',
  "Your provider's terms may not allow sharing an account.",
]
const KIND_NOTE: Partial<Record<ProviderKind, string>> = {
  chatgpt_codex:
    'Borrowers can use it only while your OpenCode keeps the login fresh.',
  github_copilot:
    'This shares your GitHub sign-in until you revoke it on GitHub.',
}
const LOGIN_NOT_SHARED = 'this login cannot be shared'
const CODEX_REUSE_NOTE =
  "This computer's ChatGPT sign-in will replace the one this provider has, and is kept fresh from here."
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
  /** The API key, or a sign-in's access token; never its refresh token. */
  readonly secret?: string
  readonly credentialId?: string
  readonly codex?: CodexSignIn
  readonly wireApis?: Readonly<Record<string, WireApi | undefined>>
  readonly reason?: string
}

interface Stored {
  readonly id: string
  readonly value: Record<string, unknown>
}

export interface CodexSignIn {
  readonly access: string
  readonly expires: number
  readonly accountId: string
}

/**
 * Registers one of the user's OpenCode API keys, or picks its registered twin. For a twin that
 * takes this computer's Codex sign-in, `login` is for the caller to remember once it is shared.
 */
export async function fromOpenCode(
  ui: Ui,
  client: ApiClient,
  { origin, owner, opencode, storage }: CommandContext,
  registered: readonly Provider[]
): Promise<{ provider: Provider; login?: Login } | undefined> {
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
      `OpenCode has no API key or sign-in the server can use. Env var keys: ${ENV_NOTE}.`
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
      message: [
        `${plain(twin.display_name)} (${plain(where.join(', '))}) is already on ${origin}. Use the existing one?`,
        ...(picked.codex !== undefined ? [CODEX_REUSE_NOTE] : []),
      ].join(' '),
      label: { confirm: 'Use existing' },
    })
    if (use !== true) return undefined
    // Its stored token may be stale or another login's; keep-fresh sends this one.
    return picked.codex !== undefined && picked.credentialId !== undefined
      ? {
          provider: twin,
          login: {
            origin,
            owner,
            provider: twin.id,
            credential: picked.credentialId,
          },
        }
      : { provider: twin }
  }
  const created = await register(ui, client, origin, picked)
  if (
    created !== undefined &&
    picked.codex !== undefined &&
    picked.credentialId !== undefined
  )
    await rememberLogin(storage, {
      origin,
      owner,
      provider: created.id,
      credential: picked.credentialId,
      expires: picked.codex.expires,
    })
  return created === undefined ? undefined : { provider: created }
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
      ...(isSubscription(row.kind)
        ? [
            ...SUBSCRIPTION_NOTE,
            ...(KIND_NOTE[row.kind] === undefined ? [] : [KIND_NOTE[row.kind]]),
          ]
        : [`Your API key will be stored encrypted on ${origin}.`]),
    ].join('\n'),
    label: { confirm: 'Register' },
  })
  // Opens synchronously, as in selectWide; the default width breaks a URL mid-line.
  ui.dialog.set({ size: 'large' })
  const confirmed = await confirming
  if (confirmed !== true || row.secret === undefined) return undefined
  const { codex, wireApis } = row
  let created: Provider
  try {
    created = await unwrap(
      client.POST('/providers', {
        body: {
          kind: row.kind,
          display_name: row.name,
          ...(row.baseUrl !== undefined && { base_url: row.baseUrl }),
          credential: row.secret,
          ...(credentialType(row.kind) === 'oauth' && {
            credential_type: 'oauth' as const,
          }),
          ...(codex !== undefined && {
            credential_expires_at: new Date(codex.expires).toISOString(),
            credential_account_id: codex.accountId,
          }),
          ...(isSubscription(row.kind) && { subscription: true }),
          models,
          ...(wireApis !== undefined && {
            wire_apis: Object.fromEntries(
              models.flatMap((id) => {
                const wire = wireApis[id]
                return wire === undefined ? [] : [[id, wire]]
              })
            ),
          }),
          visibility: 'private',
        },
      })
    )
  } catch (error) {
    throw new CommandError(
      scrub(failureMessage(error), [row.secret, codex?.accountId])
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
    const id = text(credential.id)
    if (
      integration === undefined ||
      id === undefined ||
      credential.active !== true ||
      !isRecord(credential.value) ||
      text(credential.value.type) === undefined
    )
      continue
    stored.set(integration, { id, value: credential.value })
  }
  const modelList = records(models)
  const rows = records(providers).flatMap((provider) => {
    const id = text(provider.id)
    if (id === undefined || id === PROVIDER_ID) return []
    const credential = stored.get(text(provider.integrationID) ?? id)
    const kind = kindOf(provider, credential?.value)
    return kind === undefined
      ? []
      : [candidate(provider, id, kind, credential, modelList)]
  })
  return [
    ...rows.filter((row) => row.reason === undefined),
    ...rows.filter((row) => row.reason !== undefined),
  ]
}

function candidate(
  provider: Record<string, unknown>,
  id: string,
  kind: ProviderKind,
  credential: Stored | undefined,
  modelList: readonly Record<string, unknown>[]
): Candidate {
  const settings = isRecord(provider.settings) ? provider.settings : {}
  const value = credential?.value
  const wanted = credentialType(kind) === 'oauth' ? 'oauth' : 'key'
  const secret =
    value === undefined
      ? isSubscription(kind)
        ? undefined
        : text(settings.apiKey)
      : value.type === wanted
        ? text(wanted === 'oauth' ? value.access : value.key)
        : undefined
  const codex = kind === 'chatgpt_codex' ? codexSignIn(value) : undefined
  const listed = chatModels(modelList, id)
  const routed = kind === 'opencode_go' || kind === 'github_copilot'
  const usable = routed
    ? listed.filter((model) => WIRE_APIS.has(model.package))
    : listed
  const ids = usable.map((model) => model.id)
  const base = baseUrlFor(kind, text(settings.baseURL))
  const row = {
    name: Array.from(plain(provider.name, id))
      .slice(0, MAX_NAME_CHARS)
      .join(''),
    kind,
    ...(base.baseUrl !== undefined && { baseUrl: base.baseUrl }),
    models: ids.slice(0, MAX_MODELS),
    offered: ids.length,
    ...(secret !== undefined && { secret }),
    ...(credential !== undefined && { credentialId: credential.id }),
    ...(typeof codex === 'object' && { codex }),
    ...(routed && {
      wireApis: Object.fromEntries(
        usable.map((model) => [model.id, WIRE_APIS.get(model.package)])
      ),
    }),
  }
  const reason =
    value !== undefined && value.type !== wanted
      ? wrongLogin(kind, value)
      : typeof codex === 'string'
        ? codex
        : (base.reason ??
          (secret === undefined
            ? wanted === 'oauth'
              ? 'no sign-in found'
              : 'no API key found'
            : ids.length === 0
              ? 'no chat models'
              : undefined))
  return { ...row, ...(reason !== undefined && { reason }) }
}

function kindOf(
  provider: Record<string, unknown>,
  credential: Record<string, unknown> | undefined
): ProviderKind | undefined {
  const integration = text(provider.integrationID)
  const { id } = provider
  if (integration === 'anthropic' && id === 'anthropic') return 'anthropic'
  if (integration === 'openai' && id === 'openai')
    return isCodexLogin(credential) ? 'chatgpt_codex' : 'openai'
  if (integration === 'github-copilot' && id === 'github-copilot')
    return 'github_copilot'
  if (id === 'opencode-go') return 'opencode_go'
  // OpenCode's own provider is listed only to say why its account sign-in is not shared.
  if (id === 'opencode' && integration === 'opencode')
    return credential?.type === 'oauth' ? 'opencode_go' : undefined
  // A provider from the user's own config has no integration.
  if (integration === undefined && provider.package === COMPATIBLE_PACKAGE)
    return 'openai_compatible'
  return undefined
}

function wrongLogin(
  kind: ProviderKind,
  credential: Record<string, unknown>
): string {
  if (kind === 'opencode_go' && credential.type === 'oauth')
    return 'account sign-in: add a Go key instead'
  if (credential.methodID === 'chatgpt-token-sharing')
    return 'ChatGPT token sharing cannot be passed on'
  return LOGIN_NOT_SHARED
}

// The server allows a Copilot sign-in only on its own hosts, so one OpenCode sends elsewhere
// stays out.
function baseUrlFor(
  kind: ProviderKind,
  baseUrl: string | undefined
): { readonly baseUrl?: string; readonly reason?: string } {
  const official = OFFICIAL_BASE_URL[kind]
  if (kind === 'openai_compatible')
    return isHttps(baseUrl)
      ? { baseUrl }
      : { reason: 'needs an https base URL' }
  if (official !== undefined)
    return baseUrl === undefined || trimSlash(baseUrl) === official
      ? {}
      : { reason: 'uses a custom base URL' }
  if (kind !== 'github_copilot' || baseUrl === undefined) return {}
  const url = trimSlash(baseUrl)
  if (url === COPILOT_BASE_URL) return {}
  const host = isHttps(url) ? new URL(url).hostname : ''
  return host.endsWith('.githubcopilot.com')
    ? { baseUrl: url }
    : { reason: 'Copilot endpoint not allowed' }
}

/** Whether OpenCode holds this credential value as a ChatGPT (Codex) sign-in that may be shared. */
export function isCodexLogin(value: unknown): boolean {
  return (
    isRecord(value) &&
    value.type === 'oauth' &&
    CODEX_METHODS.has(String(value.methodID))
  )
}

/** OpenCode's ChatGPT (Codex) sign-in as the server takes it, or why it cannot be shared. */
export function codexSignIn(value: unknown): CodexSignIn | string {
  const access = isRecord(value) ? text(value.access) : undefined
  if (!isRecord(value) || access === undefined) return 'no sign-in found'
  const { expires } = value
  if (
    typeof expires !== 'number' ||
    expires <= 0 ||
    !Number.isFinite(new Date(expires).getTime())
  )
    return 'sign-in has no expiry'
  // OpenCode renews the token only when one of its models is used.
  if (expires <= Date.now())
    return 'sign-in expired: use a ChatGPT model in OpenCode once to renew it'
  const metadata = isRecord(value.metadata) ? value.metadata : {}
  const accountId = text(metadata.accountID) ?? accountClaim(access)
  if (accountId === undefined || [...accountId].length > MAX_ACCOUNT_ID_CHARS)
    return 'no ChatGPT account id'
  return { access, expires, accountId }
}

// The claims OpenCode's openai plugin reads, in its order, when the login stored no account.
function accountClaim(token: string): string | undefined {
  let claims: unknown
  try {
    claims = JSON.parse(
      Buffer.from(token.split('.')[1] ?? '', 'base64url').toString()
    )
  } catch {
    return undefined
  }
  if (!isRecord(claims)) return undefined
  const auth = claims['https://api.openai.com/auth']
  const [organization]: unknown[] = Array.isArray(claims.organizations)
    ? claims.organizations
    : []
  return (
    text(claims.chatgpt_account_id) ??
    (isRecord(auth) ? text(auth.chatgpt_account_id) : undefined) ??
    (isRecord(organization) ? text(organization.id) : undefined)
  )
}

function isSubscription(kind: ProviderKind): boolean {
  return (
    kind === 'github_copilot' ||
    kind === 'chatgpt_codex' ||
    kind === 'opencode_go'
  )
}

function credentialType(kind: ProviderKind): 'oauth' | 'api_key' {
  return kind === 'github_copilot' || kind === 'chatgpt_codex'
    ? 'oauth'
    : 'api_key'
}

export function scrub(
  message: string,
  secrets: readonly (string | undefined)[]
): string {
  return secrets.reduce<string>(
    (shown, secret) =>
      secret === undefined ? shown : shown.replaceAll(secret, '[hidden]'),
    message
  )
}

// The API model id, not OpenCode's alias, since the server sends it upstream.
function chatModels(
  models: readonly Record<string, unknown>[],
  providerID: string
): { readonly id: string; readonly package: unknown }[] {
  const seen = new Set<string>()
  return models.flatMap((model) => {
    const id = text(model.modelID) ?? text(model.id)
    if (
      model.providerID !== providerID ||
      model.enabled === false ||
      (model.type ?? 'chat') !== 'chat' ||
      id === undefined ||
      id.trim() === '' ||
      [...id].length > MAX_MODEL_ID_LENGTH ||
      seen.has(id)
    )
      return []
    seen.add(id)
    return [{ id, package: model.package }]
  })
}

function summary(row: Candidate): string {
  const host =
    row.baseUrl === undefined ? [] : [plain(new URL(row.baseUrl).host)]
  return [row.kind, ...host, count(row.models.length, 'model')].join(' · ')
}

export function records(answer: unknown): Record<string, unknown>[] {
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
