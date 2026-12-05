import { type ApiClient, ApiError, unwrap } from '@token-splitwise/sdk'
import { hostname } from 'node:os'
import {
  type Config,
  type Env,
  type Labels,
  SESSION_TOKEN_SOURCE,
  apiKeyProblem,
  createApiClient,
  loadConfig,
  parseOrigin,
  serverFetch,
  sessionTokenProblem,
} from './config'
import type { ReloadResult } from './constants'
import { CommandError, failureMessage } from './errors'
import { type Variant, count, day, plain, selectWide, toast } from './format'
import {
  type SavedSettings,
  deleteSettings,
  readSettings,
  saveSettings,
  settingsPath,
} from './settings-file'
import type { SelectOption, TuiContext, Ui } from './tui'

export const SETTINGS = 'settings'
export const SETTINGS_OPTION: SelectOption<typeof SETTINGS> = {
  title: 'Settings',
  value: SETTINGS,
  description: 'Server, API key and session token',
}

export type Apply = () => Promise<ReloadResult | undefined>

type Action = () => Promise<void>
type Name = keyof typeof ENV_NAMES

interface Field {
  readonly value: string
  readonly source: 'env' | 'saved' | 'option'
}

interface Screen {
  readonly ui: Ui
  readonly env: Env
  readonly fetchImpl: typeof fetch
  readonly apply: Apply
  readonly path: string
}

interface State {
  readonly saved: SavedSettings
  readonly config: Config | undefined
  readonly url: Field | undefined
  readonly apiKey: Field | undefined
  readonly sessionToken: Field | undefined
}

type Check =
  | { readonly status: 'ok'; readonly handle?: string }
  | { readonly status: 'refused' }
  | { readonly status: 'unverified'; readonly reason: string }

const VISIBLE = 'Visible while you type.'
const LABELS: Labels = {
  url: 'Server URL',
  apiKey: 'API key',
  sessionToken: 'Session token',
}
const ENV_NAMES = {
  url: 'TOKEN_SPLITWISE_URL',
  apiKey: 'TOKEN_SPLITWISE_API_KEY',
  sessionToken: 'TOKEN_SPLITWISE_SESSION_TOKEN',
} as const
const FORGET_MESSAGE =
  "Forget the saved server, API key and session token? The API key this computer created is revoked; a pasted one is not, so revoke it in the dashboard's Settings → API keys if this computer should lose access."
const CHANGE_SERVER_MESSAGE =
  'Changing the server removes the saved API key and session token from this computer, revokes the API key it created, if any, and signs that session out. Continue?'
const NOT_REVOKED =
  " Couldn't revoke the key this computer created earlier (it may belong to another account). Revoke it in the dashboard: Settings → API keys."
const KEY_LIMIT_MESSAGE =
  "You already have 25 active API keys. Revoke one in the dashboard's Settings → API keys."
const MAX_KEY_NAME = 64

export async function openSettings(
  ctx: TuiContext,
  env: Env,
  fetchImpl: typeof fetch,
  apply: Apply
): Promise<void> {
  const screen: Screen = {
    ui: ctx.ui,
    env,
    fetchImpl,
    apply,
    path: shownPath(env),
  }
  let opening = true
  for (;;) {
    const { settings: saved, problem } = readSettings(env)
    const loaded = loadConfig(ctx.options, env, saved)
    const state: State = {
      saved,
      config: loaded.status === 'configured' ? loaded.config : undefined,
      url: field('url', env, saved, ctx.options),
      apiKey: field('apiKey', env, saved, ctx.options),
      sessionToken: field('sessionToken', env, saved, ctx.options),
    }
    if (opening) {
      const notes = [
        problem,
        loaded.status === 'configured'
          ? loaded.notice
          : state.url && `Token Splitwise is not set up: ${loaded.reason}`,
      ].filter((note) => note !== undefined)
      if (notes.length > 0) toast(ctx.ui, `${notes.join('. ')}.`, 'warning')
      opening = false
    }
    const action = await selectWide(
      ctx.ui,
      { title: 'Token Splitwise settings', options: rows(screen, state) },
      'xlarge'
    )
    if (action === undefined) return
    try {
      await action()
    } catch (error) {
      toast(ctx.ui, failureMessage(error), 'error')
    }
  }
}

function rows(s: Screen, state: State): SelectOption<Action>[] {
  const describe = (name: Name, shown: (value: string) => string) => {
    const current = state[name]
    return current === undefined
      ? 'not set'
      : `${shown(current.value)} · ${sourceText(name, current.source, s.path)}`
  }
  const session = state.saved.session
  const keyless = state.config?.apiKey === undefined ? state.config : undefined
  const sessionToken = keyless?.sessionToken
  return [
    {
      title: 'Server',
      value: () => editServer(s, state),
      description: describe('url', (url) => originOf(url) ?? 'not a valid URL'),
    },
    {
      title: 'API key',
      value: () => editApiKey(s, state),
      description: describe('apiKey', maskKey),
    },
    {
      title: 'Session',
      value: () => editSession(s, state),
      description: describe('sessionToken', (token) =>
        state.sessionToken?.source === 'saved' && session !== undefined
          ? sessionText(session, token)
          : maskToken(token)),
    },
    ...(keyless !== undefined && sessionToken !== undefined
      ? [
          {
            title: 'Create an API key for this computer',
            value: () =>
              createKey(s, state.saved, keyless.apiBaseUrl, sessionToken),
            description: 'The key is saved here and never shown',
          },
        ]
      : []),
    ...(Object.keys(state.saved).length === 0
      ? []
      : [
          {
            title: 'Forget saved settings',
            value: () => forget(s, state),
            description: 'Sign out and delete the settings file',
          },
        ]),
  ]
}

async function editServer(s: Screen, state: State): Promise<void> {
  if (state.url?.source === 'env') return envAlert(s.ui, 'Server', 'url')
  const savedOrigin = originOf(state.saved.url)
  const choice =
    state.saved.url === undefined
      ? 'change'
      : await choose(
          s.ui,
          'Server',
          'Change the server',
          'Clear the saved server'
        )
  if (choice === undefined) return
  let url: string | undefined
  if (choice === 'change') {
    const typed = await s.ui.dialog.prompt({
      title: 'Server URL',
      description: 'For example https://splitwise.example.com.',
      ...(savedOrigin !== undefined && { value: savedOrigin }),
    })
    if (typed === undefined) return
    const parsed = parseOrigin(typed.trim(), LABELS.url)
    if ('error' in parsed) return toast(s.ui, `${parsed.error}.`, 'error')
    url = parsed.origin
  }
  let note = ''
  if (hasSecrets(state.saved) && url !== savedOrigin) {
    const confirmed = await s.ui.dialog.confirm({
      title: 'Change the server',
      message: CHANGE_SERVER_MESSAGE,
      label: { confirm: 'Change server' },
      danger: true,
    })
    if (confirmed !== true) return
    note = await forgetSecrets(s, state.saved)
    save(s, { url })
  } else save(s, { ...state.saved, url })
  const done = url === undefined ? 'Removed the saved server.' : 'Saved.'
  await applied(s, `${done}${note}`)
}

async function editApiKey(s: Screen, state: State): Promise<void> {
  if (state.apiKey?.source === 'env') return envAlert(s.ui, 'API key', 'apiKey')
  const choice =
    state.saved.apiKey === undefined
      ? 'change'
      : await choose(
          s.ui,
          'API key',
          'Paste a new API key',
          'Clear the saved API key'
        )
  if (choice === undefined) return
  if (choice === 'clear') {
    save(s, { ...state.saved, apiKey: undefined })
    return applied(s, 'Removed the saved API key.')
  }
  const origin = originOf(state.url?.value)
  if (origin === undefined) return toast(s.ui, 'Set the server first.', 'error')
  const typed = await s.ui.dialog.prompt({
    title: 'Paste API key',
    description: `Create one in the dashboard's Settings → API keys. ${VISIBLE}`,
  })
  if (typed === undefined) return
  const apiKey = typed.trim()
  const problem = apiKeyProblem(apiKey, LABELS)
  if (problem !== undefined) return toast(s.ui, `${problem}.`, 'error')
  const check = await checkKey(s, origin, apiKey)
  if (!(await accepted(s.ui, check, 'this key'))) return
  saveFor(s, state.saved, origin, { apiKey })
  await applied(s, 'Saved.')
}

async function editSession(s: Screen, state: State): Promise<void> {
  if (state.sessionToken?.source === 'env')
    return envAlert(s.ui, 'Session', 'sessionToken')
  const choice =
    state.saved.sessionToken === undefined
      ? 'change'
      : await choose(
          s.ui,
          'Session',
          'Paste a new session token',
          'Sign out and clear the saved session token'
        )
  if (choice === undefined) return
  if (choice === 'clear') {
    await signOut(s, state.saved)
    save(s, { ...state.saved, sessionToken: undefined, session: undefined })
    return applied(s, 'Removed the saved session token.')
  }
  const origin = originOf(state.url?.value)
  if (origin === undefined) return toast(s.ui, 'Set the server first.', 'error')
  const typed = await s.ui.dialog.prompt({
    title: 'Paste session token',
    description: `Get one from ${SESSION_TOKEN_SOURCE}. ${VISIBLE}`,
  })
  if (typed === undefined) return
  const sessionToken = typed.trim()
  const problem = sessionTokenProblem(sessionToken, LABELS)
  if (problem !== undefined) return toast(s.ui, `${problem}.`, 'error')
  const check = await checkSession(s, origin, sessionToken)
  if (!(await accepted(s.ui, check, 'this session token'))) return
  const handle = check.status === 'ok' ? check.handle : undefined
  saveFor(s, state.saved, origin, {
    sessionToken,
    session: handle === undefined ? undefined : { handle },
  })
  await applied(s, 'Saved.')
}

async function forget(s: Screen, state: State): Promise<void> {
  const confirmed = await s.ui.dialog.confirm({
    title: 'Forget saved settings',
    message: FORGET_MESSAGE,
    label: { confirm: 'Forget settings' },
    danger: true,
  })
  if (confirmed !== true) return
  const note = await forgetSecrets(s, state.saved)
  try {
    deleteSettings(s.env)
  } catch {
    throw new CommandError(`Couldn't delete ${s.path}.`)
  }
  await applied(s, `Forgot the saved settings.${note}`)
}

// The secret is returned only once, so it is saved before anything else can fail.
async function createKey(
  s: Screen,
  saved: SavedSettings,
  apiBaseUrl: string,
  sessionToken: string
): Promise<void> {
  const origin = new URL(apiBaseUrl).origin
  const suggested = `OpenCode (${plain(hostname(), 'this computer')})`
  const typed = await s.ui.dialog.prompt({
    title: 'Name the API key',
    description:
      "It is listed under this name in the dashboard's Settings → API keys.",
    value: Array.from(suggested).slice(0, MAX_KEY_NAME).join(''),
  })
  if (typed === undefined) return
  const name = typed.trim()
  const length = Array.from(name).length
  if (length === 0 || length > MAX_KEY_NAME)
    return toast(s.ui, 'The name must be 1 to 64 characters.', 'error')
  const client = sessionClient(s, origin, sessionToken)
  let created: { id: unknown; secret: unknown }
  try {
    created = await unwrap(client.POST('/me/api-keys', { body: { name } }))
  } catch (error) {
    throw new CommandError(createFailure(error))
  }
  const { id, secret } = created
  if (typeof id !== 'string' || id === '') {
    throw new CommandError(
      `The server did not say which API key it created; revoke "${plain(name)}" in the dashboard's Settings → API keys.`
    )
  }
  if (typeof secret !== 'string' || apiKeyProblem(secret, LABELS)) {
    await revoke(client, id)
    throw new CommandError('The server answered with an unusable API key.')
  }
  try {
    saveFor(s, saved, origin, { apiKey: secret, createdKeyId: id })
  } catch {
    throw new CommandError(
      (await revoke(client, id))
        ? `Couldn't save the new API key to ${s.path}, so it was revoked.`
        : `Couldn't save the new API key to ${s.path}, and revoking it failed; revoke "${plain(name)}" in the dashboard's Settings → API keys.`
    )
  }
  const note =
    saved.createdKeyId !== undefined &&
    originOf(saved.url) === origin &&
    !(await revoke(client, saved.createdKeyId))
      ? NOT_REVOKED
      : ''
  await applied(s, `Created and saved the API key "${plain(name)}".${note}`)
}

function createFailure(error: unknown): string {
  if (error instanceof ApiError && error.status === 409)
    return KEY_LIMIT_MESSAGE
  if (error instanceof ApiError && error.status === 401)
    return 'Your session expired or was revoked. Paste a new session token under Session.'
  return failureMessage(error)
}

async function checkKey(
  s: Screen,
  origin: string,
  apiKey: string
): Promise<Check> {
  try {
    const response = await serverFetch(origin, s.fetchImpl)(
      `${origin}/v1/models`,
      {
        headers: { Authorization: `Bearer ${apiKey}` },
      }
    )
    await response.body?.cancel()
    if (response.status === 401) return { status: 'refused' }
    return response.ok
      ? { status: 'ok' }
      : {
          status: 'unverified',
          reason: `${origin} answered HTTP ${response.status}.`,
        }
  } catch (error) {
    return { status: 'unverified', reason: failureMessage(error) }
  }
}

async function checkSession(
  s: Screen,
  origin: string,
  sessionToken: string
): Promise<Check> {
  try {
    const me = await unwrap(sessionClient(s, origin, sessionToken).GET('/me'))
    const handle = plain(me.handle, '', 32)
    return { status: 'ok', ...(handle !== '' && { handle }) }
  } catch (error) {
    if (error instanceof ApiError && error.status === 401)
      return { status: 'refused' }
    return {
      status: 'unverified',
      reason:
        error instanceof ApiError
          ? `${origin} answered HTTP ${error.status}.`
          : failureMessage(error),
    }
  }
}

async function accepted(ui: Ui, check: Check, what: string): Promise<boolean> {
  if (check.status === 'refused') {
    toast(
      ui,
      `The server refused ${what} (HTTP 401). Nothing was saved.`,
      'error'
    )
    return false
  }
  if (check.status === 'ok') return true
  const confirmed = await ui.dialog.confirm({
    title: 'Not checked',
    message: `${check.reason} Save anyway?`,
  })
  return confirmed === true
}

/** Best effort; returns the sentence to add when the created key could not be revoked. */
async function forgetSecrets(s: Screen, saved: SavedSettings): Promise<string> {
  const origin = originOf(saved.url)
  const revoked =
    saved.createdKeyId === undefined ||
    (origin !== undefined &&
      saved.sessionToken !== undefined &&
      (await revoke(
        sessionClient(s, origin, saved.sessionToken),
        saved.createdKeyId
      )))
  await signOut(s, saved)
  return revoked ? '' : NOT_REVOKED
}

async function revoke(client: ApiClient, keyId: string): Promise<boolean> {
  try {
    const { response } = await client.DELETE('/me/api-keys/{keyId}', {
      params: { path: { keyId } },
    })
    // A 404 can mean the saved session now belongs to another account, leaving the key live.
    return response.ok
  } catch {
    return false
  }
}

// Best effort: the token is removed from this computer either way.
async function signOut(s: Screen, saved: SavedSettings): Promise<void> {
  const origin = originOf(saved.url)
  if (origin === undefined || saved.sessionToken === undefined) return
  await sessionClient(s, origin, saved.sessionToken)
    .POST('/auth/logout')
    .catch(() => {})
}

function sessionClient(
  s: Screen,
  origin: string,
  sessionToken: string
): ApiClient {
  return createApiClient(
    {
      apiBaseUrl: `${origin}/api`,
      proxyBaseUrl: `${origin}/v1`,
      sessionToken,
      apiKey: undefined,
    },
    serverFetch(origin, s.fetchImpl)
  )
}

// A saved secret is used only for the saved URL, so it is saved together with the server it was
// checked against; secrets saved for another server are dropped rather than sent to this one.
function saveFor(
  s: Screen,
  saved: SavedSettings,
  origin: string,
  changes: SavedSettings
): void {
  const base = originOf(saved.url) === origin ? saved : {}
  save(s, { ...base, url: origin, ...changes })
}

function save(s: Screen, settings: SavedSettings): void {
  try {
    saveSettings(s.env, settings)
  } catch {
    throw new CommandError(`Couldn't save the settings to ${s.path}.`)
  }
}

async function applied(s: Screen, done: string): Promise<void> {
  const [message, variant] = outcome(await s.apply())
  toast(s.ui, `${done} ${message}`, variant)
}

function outcome(result: ReloadResult | undefined): [string, Variant] {
  if (result === undefined)
    return [
      "The server half didn't answer; restart OpenCode to apply it.",
      'warning',
    ]
  const reason = plain(result.reason)
  if (result.status === 'not_configured')
    return [`Token Splitwise is not set up: ${reason}.`, 'warning']
  if (result.status === 'no_key')
    return ['No API key; models from Token Splitwise are off.', 'info']
  if (result.status === 'reload_failed')
    return [
      "The provider wasn't reloaded; it retries within about 30 s.",
      'warning',
    ]
  if (result.status === 'refresh_failed') {
    const kept = `Couldn't refresh the models; keeping the ${result.models} you had`
    return [reason === '' ? `${kept}.` : `${kept} (${reason}).`, 'warning']
  }
  const models = `Provider updated: ${count(result.models, 'model')}`
  return reason === ''
    ? [`${models}.`, 'success']
    : [`${models} (${reason}).`, 'warning']
}

function field(
  name: Name,
  env: Env,
  saved: SavedSettings,
  options: Readonly<Record<string, unknown>>
): Field | undefined {
  const fromEnv = env[ENV_NAMES[name]]
  if (fromEnv) return { value: fromEnv, source: 'env' }
  const fromSaved = saved[name]
  if (fromSaved) return { value: fromSaved, source: 'saved' }
  const option = options.serverUrl
  if (name === 'url' && typeof option === 'string' && option !== '')
    return { value: option, source: 'option' }
  return undefined
}

function sourceText(name: Name, source: Field['source'], path: string): string {
  if (source === 'env') return `from ${ENV_NAMES[name]} (environment)`
  if (source === 'saved') return `saved in ${path}`
  return 'opencode.json option serverUrl'
}

// The same 12 characters the dashboard shows; a real key has 35 more.
function maskKey(apiKey: string): string {
  return apiKey.startsWith('tsk_') && apiKey.length >= 24
    ? `${apiKey.slice(0, 12)}…`
    : 'set'
}

function maskToken(sessionToken: string): string {
  return sessionToken.startsWith('tss_') ? 'tss_…' : 'set'
}

function sessionText(
  session: NonNullable<SavedSettings['session']>,
  sessionToken: string
): string {
  const handle = plain(session.handle, '', 32)
  if (handle === '') return maskToken(sessionToken)
  const until =
    session.expiresAt === undefined ? undefined : day(session.expiresAt)
  return until === undefined ? `@${handle}` : `@${handle} until ${until}`
}

// A select row drops a detail that does not fit, and the full path rarely does.
function shownPath(env: Env): string {
  const path = settingsPath(env)
  if (path === undefined) return 'the settings file'
  const home = env.HOME
  return home && path.startsWith(`${home}/`)
    ? `~${path.slice(home.length)}`
    : path
}

function originOf(url: string | undefined): string | undefined {
  if (url === undefined) return undefined
  const parsed = parseOrigin(url, '')
  return 'origin' in parsed ? parsed.origin : undefined
}

function hasSecrets(saved: SavedSettings): boolean {
  return (
    saved.apiKey !== undefined ||
    saved.sessionToken !== undefined ||
    saved.createdKeyId !== undefined
  )
}

function choose(
  ui: Ui,
  title: string,
  change: string,
  clear: string
): Promise<'change' | 'clear' | undefined> {
  return ui.dialog.select<'change' | 'clear'>({
    title,
    options: [
      { title: change, value: 'change' },
      { title: clear, value: 'clear' },
    ],
  })
}

function envAlert(ui: Ui, title: string, name: Name): Promise<void> {
  return ui.dialog.alert({
    title,
    message: `${ENV_NAMES[name]} is set in the environment and wins over a saved value. Change it there and restart OpenCode.`,
  })
}
