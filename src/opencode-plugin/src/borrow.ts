import { type ApiClient, type components, unwrap } from '@token-splitwise/sdk'
import { CommandError } from './errors'
import {
  count,
  day,
  label,
  modelSummary,
  parseUsd,
  plain,
  selectWide,
  usd,
} from './format'
import { MODELS_REFRESH_MS, modelName } from './server'
import type { SelectOption, Ui } from './tui'

type Borrowable = components['schemas']['Borrowable']
type Model = components['schemas']['Model']
type Share = components['schemas']['Share']
type ShareRequest = components['schemas']['ShareRequest']
type ShareTerms = components['schemas']['ShareTerms']

export const PAGE_LIMIT = 100
const TERMS_DAYS = [1, 7, 30] as const
const DAY_MS = 86_400_000
const MAX_TERMS_MODELS = 100
export const MAX_MODEL_ID_LENGTH = 128
// The statuses that set Borrowable.pending_request_id.
const OPEN_REQUEST_STATUSES = ['pending', 'countered'] as const

export async function borrow(ui: Ui, client: ApiClient): Promise<void> {
  const [page, requests] = await Promise.all([
    unwrap(client.GET('/borrow', { params: { query: { limit: PAGE_LIMIT } } })),
    openRequests(client),
  ])
  const requestOf = (item: Borrowable) =>
    item.pending_request_id === undefined
      ? undefined
      : requests.get(item.pending_request_id)
  const groupOf = (item: Borrowable) => requestOf(item)?.group
  if (page.items.length === 0) {
    ui.toast.show({
      title: 'Shared with you',
      message:
        'Nothing is shared with you yet. Add friends or join a group on the dashboard.',
      variant: 'info',
    })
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
    await ui.dialog.alert(readyNotice(item, item.share))
    return
  }
  if (item.pending_request_id !== undefined) {
    const group = forGroup(groupOf(item))
    ui.toast.show({
      title: providerName(item),
      message:
        requestOf(item)?.status === 'countered'
          ? `${ownerName(item)} proposed different terms${group}. Accept or decline them in the dashboard.`
          : `You already asked ${ownerName(item)}${group}. You will be notified of their decision.`,
      variant: 'info',
    })
    return
  }
  if (item.share?.status === 'scheduled') {
    ui.toast.show({
      title: `${providerName(item)} starts ${startDay(item.share)}`,
      message: 'It appears in /models when it starts.',
      variant: 'info',
    })
    return
  }
  await ask(ui, client, item)
}

export function toOption(
  item: Borrowable,
  requestGroup?: string
): SelectOption<Borrowable> {
  const details = [
    `from ${ownerName(item)}`,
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
        ? `Group: ${plain(item.via.display_name, item.via.id)}`
        : 'Friends',
  }
}

// GET /v1/models sends the lender's handle as owned_by.
function readyNotice(
  item: Borrowable,
  share: Share
): { title: string; message: string } {
  const listed = {
    owned_by: share.lender.handle,
    provider_display_name: share.provider.display_name,
    own: false,
  }
  const choices = share.terms.models.map(
    (model) => `  ${modelName(listed, `${share.id}/${plain(model)}`)}`
  )
  return {
    title: `${providerName(item)} is ready to use`,
    message: [
      `Shared by ${ownerName(item)}: ${limits(item, share).join(', ')}.`,
      choices.length === 1
        ? 'Pick it in /models:'
        : 'Pick one of these in /models:',
      ...choices,
      `Not listed? It appears in /models within ${MODELS_REFRESH_MS / 1000} seconds.`,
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
  prefill?: ShareTerms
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
  const days = await ui.dialog.select({
    title: 'For how long?',
    ...(prefill && { current: nearestDays(prefill) }),
    options: TERMS_DAYS.map((days) => ({
      title: count(days, 'day'),
      value: days,
    })),
  })
  if (days === undefined) return undefined
  const usdLimit = await ui.dialog.prompt({
    title: 'USD limit',
    description: limitHint,
    placeholder: '5.00',
    ...(prefill?.usd_limit && { value: usd(prefill.usd_limit) }),
  })
  if (usdLimit === undefined) return undefined
  return askTerms(models, days, usdLimit)
}

function nearestDays({ starts_at, ends_at }: ShareTerms): number {
  const end = Date.parse(ends_at)
  // An ended share has no time left, so offer its whole period again.
  const from = end > Date.now() ? Date.now() : Date.parse(starts_at ?? ends_at)
  const left = (end - from) / DAY_MS
  return TERMS_DAYS.reduce((best, days) =>
    Math.abs(days - left) < Math.abs(best - left) ? days : best
  )
}

async function ask(ui: Ui, client: ApiClient, item: Borrowable): Promise<void> {
  const owner = ownerName(item)
  // Server rejects a non-friend ask without group_id; with it, an accepted share goes to the group.
  const group =
    item.via.type === 'group'
      ? { id: item.via.id, name: plain(item.via.display_name, item.via.id) }
      : undefined
  const terms = await pickTerms(
    ui,
    item.provider.models,
    `Ask ${owner} for access to ${providerName(item)}`,
    'Most you may spend on this share. Leave blank to ask without a cap.',
    item.share?.approval_mode === 'ask' ||
      item.share?.status === 'paused' ||
      item.share?.status === 'expired'
      ? item.share.terms
      : undefined
  )
  if (terms === undefined) return
  const confirmed = await ui.dialog.confirm({
    title: 'Send request?',
    message: `Ask ${owner}${forGroup(group?.name)} for ${terms.models.map((model) => plain(model)).join(', ')} until ${day(terms.ends_at)}, ${
      terms.usd_limit ? `up to ${usd(terms.usd_limit)}` : 'with no USD cap'
    }?`,
    label: { confirm: 'Ask' },
  })
  if (confirmed !== true) return
  await unwrap(
    client.POST('/share-requests', {
      params: { header: { 'Idempotency-Key': crypto.randomUUID() } },
      body: {
        provider_id: item.provider.id,
        ...(group && { group_id: group.id }),
        terms,
      },
    })
  )
  ui.toast.show({
    title: 'Request sent',
    message: `Asked ${owner} for access to ${providerName(item)}. You will be notified of their decision.`,
    variant: 'success',
  })
}

function limits(item: Borrowable, share: Share): string[] {
  const { terms } = share
  const parts = [item.remaining ? `${usd(item.remaining)} left` : 'no USD cap']
  if (terms.request_limit !== undefined) {
    parts.push(
      `${Math.max(0, terms.request_limit - share.requests_used)} of ${terms.request_limit} requests left`
    )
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
): Promise<Map<string, { status: ShareRequest['status']; group?: string }>> {
  const pages = await Promise.all(
    OPEN_REQUEST_STATUSES.map((status) =>
      unwrap(
        client.GET('/share-requests', {
          params: {
            query: { direction: 'outgoing', status, limit: PAGE_LIMIT },
          },
        })
      ).then(
        (page) => page.items,
        (): ShareRequest[] => []
      )
    )
  )
  return new Map(
    pages.flat().map((request) => [
      request.id,
      {
        status: request.status,
        ...(request.group && {
          group: label(request.group.name, request.group.id),
        }),
      },
    ])
  )
}

export function firstPage(
  title: string,
  page: { readonly next_cursor?: string | null }
): string {
  return typeof page.next_cursor === 'string'
    ? `${title} (first ${PAGE_LIMIT})`
    : title
}

export function forGroup(name: string | undefined): string {
  return name === undefined ? '' : ` for group ${name}`
}

function accessLabel(item: Borrowable): string {
  if (item.usable) return 'ready'
  if (item.pending_request_id !== undefined) return 'requested'
  if (item.share?.status === 'scheduled') return 'scheduled'
  if (item.share && item.share.status !== 'active')
    return `${item.share.status}, Ask`
  if (item.share?.approval_mode === 'ask') return 'on request'
  return 'Ask'
}

function providerName(item: Borrowable): string {
  return plain(item.provider.display_name, item.provider.id)
}

export function ownerName(item: Borrowable): string {
  return plain(item.owner.display_name, item.owner.handle)
}
