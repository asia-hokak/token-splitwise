import {
  type ApiClient,
  ApiError,
  type components,
  unwrap,
} from '@token-splitwise/sdk'
import { MODELS_REFRESH_MS } from './constants'
import { CommandError } from './errors'
import {
  PAGE_LIMIT,
  count,
  day,
  firstPage,
  info,
  label,
  listAll,
  modelName,
  modelSummary,
  num,
  parseUsd,
  plain,
  selectWide,
  success,
  twinLabels,
  usd,
  userName,
} from './format'
import type { CommandContext, SelectOption, Ui } from './tui'

type Borrowable = components['schemas']['Borrowable']
type Model = components['schemas']['Model']
type Share = components['schemas']['Share']
type ShareRequest = components['schemas']['ShareRequest']
type ShareTerms = components['schemas']['ShareTerms']

const TERMS_DAYS = [1, 7, 30] as const
const DAY_MS = 86_400_000
const MAX_TERMS_MODELS = 100
export const MAX_MODEL_ID_LENGTH = 128
const MAX_MESSAGE_LENGTH = 500
const MAX_REQUEST_LIMIT = 1_000_000_000
const MAX_OUTPUT_TOKENS = 1_000_000
// The statuses that set Borrowable.pending_request_id.
const OPEN_REQUEST_STATUSES = ['pending', 'countered'] as const

/** `reloadModels` runs after every write that succeeds, as it may change GET /v1/models. */
export async function borrow(
  ui: Ui,
  client: ApiClient,
  { reloadModels }: Pick<CommandContext, 'reloadModels'> = {
    reloadModels: () => {},
  }
): Promise<void> {
  const [page, requests] = await Promise.all([
    unwrap(client.GET('/borrow', { params: { query: { limit: PAGE_LIMIT } } })),
    openRequests(client),
  ])
  const requestOf = (item: Borrowable) =>
    item.pending_request_id === undefined
      ? undefined
      : requests.get(item.pending_request_id)
  const groupOf = (item: Borrowable) => groupName(requestOf(item))
  const usableShares = page.items.flatMap((item) =>
    item.usable && item.share ? [item.share] : []
  )
  if (page.items.length === 0) {
    info(
      ui,
      'Shared with you',
      'Nothing is shared with you yet. Add friends on the dashboard or with /friends, or ask to be added to a group.'
    )
    return
  }
  const item = await selectWide(
    ui,
    {
      title: firstPage('Shared with you', page),
      placeholder: 'Search providers',
      options: page.items.map((item) => toOption(item, groupOf(item))),
    },
    'xlarge'
  )
  if (item === undefined) return
  if (item.usable && item.share !== undefined) {
    const next = await ui.dialog.select({
      title: providerName(item),
      options: [
        { title: 'How to use it', value: 'use' },
        { title: 'Ask for different terms', value: 'ask' },
      ] as const,
    })
    if (next === undefined) return
    if (next === 'use') {
      await ui.dialog.alert(readyNotice(item, item.share, usableShares))
      return
    }
  }
  const request = requestOf(item)
  if (request?.status === 'countered' && request.counter_terms) {
    await answerCounter(
      ui,
      client,
      item,
      request,
      request.counter_terms,
      usableShares,
      reloadModels
    )
    return
  }
  if (item.pending_request_id !== undefined) {
    info(
      ui,
      providerName(item),
      `You already asked ${userName(item.owner)}${forGroup(groupOf(item))}. You will be notified of their decision.`
    )
    return
  }
  if (
    item.share?.status === 'scheduled' &&
    item.share.approval_mode === 'auto'
  ) {
    info(
      ui,
      `${providerName(item)} starts ${startDay(item.share)}`,
      'It appears in the model list when it starts.'
    )
    return
  }
  await ask(ui, client, item, reloadModels)
}

export function toOption(
  item: Borrowable,
  requestGroup?: string
): SelectOption<Borrowable> {
  const details = [
    `from ${userName(item.owner)}`,
    ...(item.share?.status === 'scheduled'
      ? [`starts ${startDay(item.share)}`]
      : []),
    ...(item.share ? limits(item, item.share) : []),
    modelSummary(item.provider.models),
    ...(requestGroup === undefined
      ? []
      : [`requested for group ${requestGroup}`]),
  ]
  return {
    title: providerName(item),
    value: item,
    description: details.join(' · '),
    footer: accessLabel(item),
    category:
      item.via.type === 'group'
        ? `Group: ${label(item.via.display_name, item.via.id)}`
        : 'Friends',
  }
}

// Names a share's model as the provider's model list does, which gets the lender's handle as
// owned_by, and tells it apart from usable shares whose model gets the same name.
function listedName(
  share: Share,
  model: string,
  usableShares: readonly Share[]
): string {
  const listed = (of: Share) => ({
    owned_by: of.lender.handle,
    provider_display_name: of.provider.display_name,
    own: false,
  })
  const nameOf = (of: Share) =>
    modelName(listed(of), `${plain(of.id)}/${plain(model)}`)
  const name = nameOf(share)
  const twins = usableShares.filter(
    (other) => other.terms.models.includes(model) && nameOf(other) === name
  )
  return modelName(
    listed(share),
    `${plain(share.id)}/${plain(model)}`,
    twinLabels(twins).get(share.id)
  )
}

function readyNotice(
  item: Borrowable,
  share: Share,
  usableShares: readonly Share[]
): { title: string; message: string } {
  const choices = share.terms.models.map(
    (model) => `  ${listedName(share, model, usableShares)}`
  )
  return {
    title: `${providerName(item)} is ready to use`,
    message: [
      `Shared by ${userName(item.owner)}: ${limits(item, share).join(', ')}.`,
      choices.length === 1
        ? 'Pick it from the model list:'
        : 'Pick one of these from the model list:',
      ...choices,
      `Not listed? It appears in the model list within ${MODELS_REFRESH_MS / 1000} seconds.`,
    ].join('\n'),
  }
}

// JSON Schema maxLength counts code points, not UTF-16 units.
function fitsModelId(id: string): boolean {
  return [...id].length <= MAX_MODEL_ID_LENGTH
}

export function askTerms(
  models: readonly string[],
  days: number,
  usdLimit: string,
  now = Date.now()
): ShareTerms {
  if (models.length > MAX_TERMS_MODELS)
    throw new CommandError(
      `Ask for at most ${MAX_TERMS_MODELS} models at once; pick one model instead.`
    )
  if (!models.every(fitsModelId))
    throw new CommandError(
      `A model id is longer than ${MAX_MODEL_ID_LENGTH} characters, so the server would reject it.`
    )
  const terms: ShareTerms = {
    ends_at: new Date(now + days * DAY_MS).toISOString(),
    models: [...models],
  }
  if (usdLimit.trim() === '') return terms
  const limit = parseUsd(usdLimit)
  if (limit === undefined)
    throw new CommandError(
      'Enter a USD limit above $0, such as 5 or 12.50, or leave it blank.'
    )
  return { ...terms, usd_limit: limit }
}

export async function pickTerms(
  ui: Ui,
  available: readonly Model[],
  title: string,
  limitHint: string,
  prefill?: ShareTerms,
  keepEnd = false
): Promise<ShareTerms | undefined> {
  // ShareTerms.models bounds: a server list outside them would only earn a 400.
  const usable = available.filter(
    (model) => model.id !== '' && fitsModelId(model.id)
  )
  if (usable.length === 0) {
    throw new CommandError('This provider lists no models that can be shared.')
  }
  const ids = usable.map((model) => model.id)
  const all: SelectOption<readonly string[]>[] =
    ids.length <= MAX_TERMS_MODELS
      ? [
          {
            title: 'All models',
            value: ids,
            description: count(ids.length, 'model'),
          },
        ]
      : []
  const shared = ids.filter((id) => prefill?.models.includes(id))
  const sharedRow: SelectOption<readonly string[]>[] =
    shared.length > 1 && shared.length < ids.length
      ? [
          {
            title: 'Shared models',
            value: shared,
            description: modelSummary(
              usable.filter((model) => shared.includes(model.id))
            ),
          },
        ]
      : []
  const models = await ui.dialog.select<readonly string[]>({
    title,
    ...(shared.length > 0 && { current: shared }),
    options: [
      ...sharedRow,
      ...all,
      ...usable.map((model) => {
        const id = plain(model.id)
        const name = label(model.display_name, model.id)
        return {
          title: name,
          value: [model.id],
          ...(name !== id && { description: id }),
        }
      }),
    ],
  })
  if (models === undefined) return undefined
  const keep = keepEnd ? prefill?.ends_at : undefined
  const keepUntil = keep && day(keep)
  const days = await ui.dialog.select<number | string>({
    title: 'For how long?',
    ...(prefill && { current: keep ?? nearestDays(prefill.ends_at) }),
    options: [
      ...(keep === undefined
        ? []
        : [
            {
              title: 'Keep current end',
              value: keep,
              ...(keepUntil && { description: `until ${keepUntil}` }),
            },
          ]),
      ...TERMS_DAYS.map((days) => ({ title: count(days, 'day'), value: days })),
    ],
  })
  if (days === undefined) return undefined
  const usdLimit = await ui.dialog.prompt({
    title: 'USD limit',
    description: limitHint,
    placeholder: '5.00',
    ...(prefill?.usd_limit && { value: usd(prefill.usd_limit) }),
  })
  if (usdLimit === undefined) return undefined
  if (typeof days === 'number') return askTerms(models, days, usdLimit)
  return { ...askTerms(models, 0, usdLimit), ends_at: days }
}

function nearestDays(endsAt: string): number {
  const left = (Date.parse(endsAt) - Date.now()) / DAY_MS
  return TERMS_DAYS.reduce((best, days) =>
    Math.abs(days - left) < Math.abs(best - left) ? days : best
  )
}

async function ask(
  ui: Ui,
  client: ApiClient,
  item: Borrowable,
  reloadModels: () => void
): Promise<void> {
  const owner = userName(item.owner)
  // Server rejects a non-friend ask without group_id; with it, an accepted share goes to the group.
  const group =
    item.via.type === 'group'
      ? { id: item.via.id, name: label(item.via.display_name, item.via.id) }
      : undefined
  const shared =
    item.usable ||
    item.share?.approval_mode === 'ask' ||
    item.share?.status === 'paused'
      ? item.share?.terms
      : undefined
  // The server refuses an output cap on a share of a chatgpt_codex provider.
  const capsOutput = item.provider.kind !== 'chatgpt_codex'
  const terms = await pickTerms(
    ui,
    item.provider.models,
    `Ask ${owner} for access to ${providerName(item)}`,
    'Most you may spend on this share. Leave blank to ask without a cap.',
    shared
  )
  if (terms === undefined) return
  const more = await ui.dialog.select({
    title: 'More terms?',
    options: [
      { title: 'Send request', value: false },
      {
        title: `Advanced: start time, request limit${capsOutput ? ', output cap' : ''}`,
        value: true,
      },
    ],
  })
  if (more === undefined) return
  const asked = more
    ? await advancedTerms(ui, terms, shared, capsOutput)
    : {
        ...terms,
        ...(shared?.request_limit !== undefined && {
          request_limit: shared.request_limit,
        }),
        ...(capsOutput &&
          shared?.max_output_tokens !== undefined && {
            max_output_tokens: shared.max_output_tokens,
          }),
      }
  if (asked === undefined) return
  const typed = await ui.dialog.prompt({
    title: 'Message (optional)',
    description: `Sent to ${owner} with your request. Up to ${MAX_MESSAGE_LENGTH} characters.`,
  })
  if (typed === undefined) return
  const message = typed.trim()
  if ([...message].length > MAX_MESSAGE_LENGTH)
    throw new CommandError(
      `Message must be ${MAX_MESSAGE_LENGTH} characters or fewer.`
    )
  const confirmed = await ui.dialog.confirm({
    title: 'Send request?',
    message: `Ask ${owner}${forGroup(group?.name)} for ${termsText(asked)}?`,
    label: { confirm: 'Ask' },
  })
  if (confirmed !== true) return
  await unwrap(
    client.POST('/share-requests', {
      params: { header: { 'Idempotency-Key': crypto.randomUUID() } },
      body: {
        provider_id: item.provider.id,
        ...(group && { group_id: group.id }),
        terms: asked,
        ...(message && { message }),
      },
    })
  )
  reloadModels()
  success(
    ui,
    'Request sent',
    `Asked ${owner} for access to ${providerName(item)}. You will be notified of their decision.`
  )
}

async function advancedTerms(
  ui: Ui,
  terms: ShareTerms,
  shared: ShareTerms | undefined,
  capsOutput: boolean
): Promise<ShareTerms | undefined> {
  const sharedStart = Date.parse(shared?.starts_at ?? '')
  const start = await promptValid(
    ui,
    {
      title: 'Start time (optional)',
      description:
        'In UTC, as YYYY-MM-DD HH:MM. Leave blank to start when accepted.',
      placeholder: 'YYYY-MM-DD HH:MM',
      ...(sharedStart > Date.now() && {
        value: new Date(sharedStart)
          .toISOString()
          .slice(0, 16)
          .replace('T', ' '),
      }),
    },
    parseStart
  )
  if (start === undefined) return undefined
  const requests = await promptValid(
    ui,
    {
      title: 'Request limit (optional)',
      description: 'Most requests you may send. Leave blank for no limit.',
      placeholder: '100',
      ...(shared?.request_limit !== undefined && {
        value: num(shared.request_limit),
      }),
    },
    (text) => parseWhole(text, MAX_REQUEST_LIMIT)
  )
  if (requests === undefined) return undefined
  const output = !capsOutput
    ? null
    : await promptValid(
        ui,
        {
          title: 'Output cap (optional)',
          description:
            'Most output tokens per request. Leave blank for no cap.',
          placeholder: '4096',
          ...(shared?.max_output_tokens !== undefined && {
            value: num(shared.max_output_tokens),
          }),
        },
        (text) => parseWhole(text, MAX_OUTPUT_TOKENS)
      )
  if (output === undefined) return undefined
  // pickTerms counted the chosen period from now; the server needs ends_at after starts_at.
  const period = nearestDays(terms.ends_at) * DAY_MS
  return {
    ...terms,
    ...(start !== null && {
      ends_at: new Date(start + period).toISOString(),
      starts_at: new Date(start).toISOString(),
    }),
    ...(requests !== null && { request_limit: requests }),
    ...(output !== null && { max_output_tokens: output }),
  }
}

/** undefined when cancelled, null when left blank. */
async function promptValid(
  ui: Ui,
  prompt: {
    title: string
    description: string
    placeholder: string
    value?: string
  },
  parse: (text: string) => number | string
): Promise<number | null | undefined> {
  let typed: string | undefined
  let problem: string | undefined
  for (;;) {
    typed = await ui.dialog.prompt({
      ...prompt,
      ...(problem !== undefined && { description: problem }),
      ...(typed !== undefined && { value: typed }),
    })
    if (typed === undefined) return undefined
    if (typed.trim() === '') return null
    const parsed = parse(typed.trim())
    if (typeof parsed === 'number') return parsed
    problem = parsed
  }
}

function parseStart(text: string): number | string {
  const match = /^(\d{4}-\d{2}-\d{2})[ T](\d{2}:\d{2})$/.exec(text)
  const minute = match && `${match[1]}T${match[2]}`
  const at = minute ? Date.parse(`${minute}:00Z`) : NaN
  // Date.parse rolls 2099-02-30 over to March instead of failing.
  if (Number.isNaN(at) || new Date(at).toISOString().slice(0, 16) !== minute)
    return 'Enter a UTC time as YYYY-MM-DD HH:MM, or leave it blank.'
  if (at <= Date.now()) return 'The start time must be in the future.'
  return at
}

function parseWhole(text: string, max: number): number | string {
  const n = /^\d+$/.test(text) ? Number(text) : 0
  return n >= 1 && n <= max
    ? n
    : `Enter a whole number from 1 to ${max}, or leave it blank.`
}

async function answerCounter(
  ui: Ui,
  client: ApiClient,
  item: Borrowable,
  request: ShareRequest,
  terms: ShareTerms,
  usableShares: readonly Share[],
  reloadModels: () => void
): Promise<void> {
  const owner = userName(item.owner)
  const provider = providerName(item)
  const group = groupName(request)
  const decision = await selectWide(
    ui,
    {
      title: `${owner} proposed different terms${forGroup(group)}`,
      options: [
        {
          title: 'Accept',
          value: 'accept',
          description: termParts(terms).join(' · '),
        },
        {
          title: 'Decline',
          value: 'decline',
          description: 'close the request',
        },
      ] as const,
    },
    'large',
    'term'
  )
  if (decision === undefined) return
  const accept = decision === 'accept'
  const confirmed = await ui.dialog.confirm({
    title: `${accept ? 'Accept' : 'Decline'} ${owner}'s counter-offer for ${provider}?`,
    message: accept
      ? `${termsText(terms)}. Access starts on these terms${
          group === undefined
            ? ''
            : ` for the whole group ${group}: every member can use ${provider}`
        }. Usage you incur is billable to you.`
      : 'The request closes. You can ask again with different terms.',
    label: { confirm: `${accept ? 'Accept' : 'Decline'} counter-offer` },
    danger: !accept,
  })
  if (confirmed !== true) return
  const path = { params: { path: { requestId: request.id } } }
  const decided = await unwrap(
    accept
      ? client.POST('/share-requests/{requestId}/accept', path)
      : client.POST('/share-requests/{requestId}/decline', path)
  ).catch((error: unknown) => {
    if (error instanceof ApiError && error.status === 404)
      throw new CommandError(
        'This counter-offer no longer exists or you no longer have access. Run /borrow again.'
      )
    throw error
  })
  reloadModels()
  if (!accept) {
    success(
      ui,
      'Counter-offer declined',
      `Declined ${owner}'s terms for ${provider}. Run /borrow to ask again with different terms.`
    )
    return
  }
  const share =
    decided.share_id === undefined
      ? undefined
      : await unwrap(
          client.GET('/shares/{shareId}', {
            params: { path: { shareId: decided.share_id } },
          })
        ).catch(() => undefined)
  const next =
    share?.status === 'active'
      ? 'Pick it from the model list.'
      : share?.status === 'scheduled'
        ? `It starts ${startDay(share)} and appears in the model list then.`
        : 'Run /borrow to see when you can use it.'
  success(
    ui,
    'Counter-offer accepted',
    `Accepted ${owner}'s terms for ${provider}. ${next}`
  )
  // Nothing is spent on a share created just now.
  if (share?.status === 'active')
    await ui.dialog.alert(
      readyNotice({ ...item, remaining: share.terms.usd_limit }, share, [
        ...usableShares.filter((other) => other.id !== share.id),
        share,
      ])
    )
}

function termsText(terms: ShareTerms): string {
  const [models, period, ...caps] = termParts(terms)
  return [`${models} ${period}`, ...caps].join(', ')
}

function termParts(terms: ShareTerms): string[] {
  const from = terms.starts_at && day(terms.starts_at)
  const until = day(terms.ends_at)
  const period = [from && `from ${from}`, until && `until ${until}`]
    .filter(Boolean)
    .join(' ')
  return [
    terms.models.map((model) => plain(model)).join(', '),
    ...(period ? [period] : []),
    terms.usd_limit ? `up to ${usd(terms.usd_limit)}` : 'with no USD cap',
    ...(terms.request_limit === undefined
      ? []
      : [`at most ${count(terms.request_limit, 'request')}`]),
    ...(terms.max_output_tokens === undefined
      ? []
      : [
          `at most ${count(terms.max_output_tokens, 'output token')} per request`,
        ]),
  ]
}

function limits(item: Borrowable, share: Share): string[] {
  const { terms } = share
  const parts = [item.remaining ? `${usd(item.remaining)} left` : 'no USD cap']
  const limit: unknown = terms.request_limit
  const used: unknown = share.requests_used
  if (limit !== undefined) {
    const left =
      typeof limit === 'number' && typeof used === 'number'
        ? Math.max(0, limit - used)
        : undefined
    parts.push(`${num(left)} of ${num(limit)} requests left`)
  }
  const until = day(terms.ends_at)
  if (until !== undefined) parts.push(`until ${until}`)
  return parts
}

function startDay(share: Share): string {
  return day(share.terms.starts_at ?? '') ?? 'later'
}

async function openRequests(
  client: ApiClient
): Promise<Map<string, ShareRequest>> {
  const pages = await Promise.all(
    OPEN_REQUEST_STATUSES.map((status) =>
      listAll((query) =>
        unwrap(
          client.GET('/share-requests', {
            params: { query: { direction: 'outgoing', status, ...query } },
          })
        )
      ).then(
        (page) => page.items,
        (): ShareRequest[] => []
      )
    )
  )
  return new Map(pages.flat().map((request) => [request.id, request]))
}

function groupName(request: ShareRequest | undefined): string | undefined {
  return request?.group && label(request.group.name, request.group.id)
}

export function forGroup(name: string | undefined): string {
  return name === undefined ? '' : ` for group ${name}`
}

function accessLabel(item: Borrowable): string {
  if (item.usable)
    return item.pending_request_id === undefined
      ? 'ready, Ask'
      : 'ready, requested'
  if (item.pending_request_id !== undefined) return 'requested'
  if (item.share?.status === 'scheduled')
    return item.share.approval_mode === 'ask'
      ? 'scheduled, on request'
      : 'scheduled'
  if (item.share && item.share.status !== 'active')
    return `${plain(item.share.status)}, Ask`
  if (item.share?.approval_mode === 'ask') return 'on request'
  return 'Ask'
}

function providerName(item: Borrowable): string {
  return label(item.provider.display_name, item.provider.id)
}
