import { type ApiClient, type components, unwrap } from '@token-splitwise/sdk'
import { PAGE_LIMIT, askTerms, fitsModelId } from './borrow'
import { CommandError } from './errors'
import {
  count,
  day,
  modelSummary,
  plain,
  selectWide,
  usd,
  wholeWordsThatFit,
} from './format'
import type { SelectOption, Ui } from './tui'

type Provider = components['schemas']['Provider']
type Model = components['schemas']['Model']
type Grantee = components['schemas']['Grantee']
type ApprovalMode = components['schemas']['ApprovalMode']
type Share = components['schemas']['Share']
type ShareStatus = components['schemas']['ShareStatus']
type ShareRequest = components['schemas']['ShareRequest']
type ShareTerms = components['schemas']['ShareTerms']

type ShareAction = 'pause' | 'resume' | 'revoke'
type Decision = 'accept' | 'counter' | 'decline'

// Mirrors the server's transitions, so the menu never offers a guaranteed 409.
const SHARE_ACTIONS: Record<ShareStatus, readonly ShareAction[]> = {
  scheduled: ['revoke'],
  active: ['pause', 'revoke'],
  paused: ['resume', 'revoke'],
  exhausted: ['revoke'],
  expired: [],
  revoked: [],
}
const ACTION_LABELS: Record<ShareAction, string> = {
  pause: 'Pause',
  resume: 'Resume',
  revoke: 'Revoke',
}
const SHARE_DAYS = [1, 7, 30] as const
const MAX_TERMS_MODELS = 100
const REQUEST_ROW_PROVIDER_WIDTH = 24
// OpenCode shows about 60 title columns: provider + " for group " + group + " · asked by" = 60.
const REQUEST_ROW_NAMES_WIDTH = 38
const CREDENTIAL_MISSING = 'credential missing — re-enter it in the dashboard'

interface Page<Item> {
  readonly items: readonly Item[]
  readonly next_cursor?: string | null
}

interface Recipient {
  readonly grantee: Pick<Grantee, 'type' | 'id'>
  readonly name: string
}

export async function lend(ui: Ui, client: ApiClient): Promise<void> {
  const [providers, shares, requests] = await Promise.all([
    unwrap(
      client.GET('/providers', { params: { query: { limit: PAGE_LIMIT } } })
    ),
    unwrap(client.GET('/shares', { params: { query: { limit: PAGE_LIMIT } } })),
    unwrap(
      client.GET('/share-requests', {
        params: {
          query: {
            direction: 'incoming',
            status: 'pending',
            limit: PAGE_LIMIT,
          },
        },
      })
    ),
  ])
  const live = shares.items.filter(
    (share) => (SHARE_ACTIONS[share.status] ?? []).length > 0
  )
  const choice = await ui.dialog.select({
    title: 'Lend your providers',
    options: [
      {
        title: 'Share a provider',
        value: 'share' as const,
        description: count(providers.items.length, 'provider'),
      },
      {
        title: 'Your shares',
        value: 'shares' as const,
        description: `${live.length} active, paused or scheduled`,
      },
      {
        title: 'Requests for access',
        value: 'requests' as const,
        description: `${requests.items.length} waiting for you`,
      },
    ],
  })
  if (choice === 'share') await shareProvider(ui, client, providers)
  if (choice === 'shares')
    await manageShare(ui, client, { ...shares, items: live })
  if (choice === 'requests')
    await answerRequest(ui, client, requests, providers.items)
}

async function shareProvider(
  ui: Ui,
  client: ApiClient,
  providers: Page<Provider>
): Promise<void> {
  if (providers.items.length === 0) {
    info(ui, 'Nothing to share', 'Register a provider on the dashboard first.')
    return
  }
  const provider = await selectWide(ui, {
    title: firstPage('Share which provider?', providers),
    options: providers.items.map((item) => ({
      title: providerName(item),
      value: item,
      description: [
        ...(item.credential_set === false ? [CREDENTIAL_MISSING] : []),
        item.kind,
        modelSummary(item.models),
      ].join(' · '),
    })),
  })
  if (provider === undefined) return
  const recipient = await pickRecipient(ui, client, providerName(provider))
  if (recipient === undefined) return
  const terms = await pickTerms(
    ui,
    provider.models,
    `Share ${providerName(provider)} with ${recipient.name}`
  )
  if (terms === undefined) return
  const approval = await ui.dialog.select<ApprovalMode>({
    title: 'How do they get access?',
    options: [
      {
        title: 'Right away',
        value: 'auto',
        description: 'Usable as soon as the share starts',
      },
      {
        title: 'Ask first',
        value: 'ask',
        description: 'They ask, you approve each request',
      },
    ],
  })
  if (approval === undefined) return
  const confirmed = await ui.dialog.confirm({
    title: 'Share provider?',
    message: `Share ${providerName(provider)} with ${recipient.name}: ${termsSummary(terms)}, ${
      approval === 'auto' ? 'usable right away' : 'access on request'
    }.${
      provider.credential_set === false
        ? ' Its credential is missing — re-enter it in the dashboard, or their requests will fail.'
        : ''
    }`,
    label: { confirm: 'Share' },
  })
  if (confirmed !== true) return
  await unwrap(
    client.POST('/shares', {
      params: { header: { 'Idempotency-Key': crypto.randomUUID() } },
      body: {
        ...terms,
        provider_id: provider.id,
        grantee: recipient.grantee,
        approval_mode: approval,
      },
    })
  )
  success(
    ui,
    'Shared',
    `${recipient.name} can ${approval === 'auto' ? 'now use' : 'now ask for'} ${providerName(provider)}.`
  )
}

async function pickRecipient(
  ui: Ui,
  client: ApiClient,
  provider: string
): Promise<Recipient | undefined> {
  const [friends, groups] = await Promise.all([
    unwrap(
      client.GET('/friends', { params: { query: { limit: PAGE_LIMIT } } })
    ),
    unwrap(client.GET('/groups', { params: { query: { limit: PAGE_LIMIT } } })),
  ])
  const options: SelectOption<Recipient>[] = [
    ...friends.items.map(({ user }) => ({
      title: label(user.display_name, user.handle),
      value: {
        grantee: { type: 'user' as const, id: user.id },
        name: label(user.display_name, user.handle),
      },
      description: `@${plain(user.handle)}`,
      category: 'Friends',
    })),
    ...groups.items.map((group) => ({
      title: label(group.name, group.id),
      value: {
        grantee: { type: 'group' as const, id: group.id },
        name: `group ${label(group.name, group.id)}`,
      },
      description: count(group.member_count, 'member'),
      category: 'Groups',
    })),
  ]
  if (options.length === 0) {
    info(
      ui,
      'No one to share with',
      'Add friends or create a group on the dashboard first.'
    )
    return undefined
  }
  const more = { next_cursor: friends.next_cursor ?? groups.next_cursor }
  return ui.dialog.select({
    title: firstPage(`Share ${provider} with`, more),
    placeholder: 'Search friends and groups',
    options,
  })
}

async function pickTerms(
  ui: Ui,
  available: readonly Model[],
  title: string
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
  const models = await ui.dialog.select<readonly string[]>({
    title,
    options: [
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
    options: SHARE_DAYS.map((days) => ({
      title: count(days, 'day'),
      value: days,
    })),
  })
  if (days === undefined) return undefined
  const usdLimit = await ui.dialog.prompt({
    title: 'USD limit',
    description: 'Most they may spend. Leave blank for no cap.',
    placeholder: '5.00',
  })
  if (usdLimit === undefined) return undefined
  return askTerms(models, days, usdLimit)
}

async function manageShare(
  ui: Ui,
  client: ApiClient,
  shares: Page<Share>
): Promise<void> {
  if (shares.items.length === 0) {
    info(ui, 'Your shares', 'You are not sharing anything right now.')
    return
  }
  const share = await selectWide(ui, {
    title: firstPage('Your shares', shares),
    placeholder: 'Search shares',
    options: shares.items.map((item) => ({
      title: `${label(item.provider.display_name, item.provider.id)} → ${granteeName(item.grantee)}`,
      value: item,
      description: `${usd(item.spent)} spent · ${termsSummary(item.terms)}`,
      footer: item.status,
    })),
  })
  if (share === undefined) return
  const provider = label(share.provider.display_name, share.provider.id)
  const grantee = granteeName(share.grantee)
  const action = await ui.dialog.select({
    title: `${provider} → ${grantee} (${share.status})`,
    options: SHARE_ACTIONS[share.status].map((value) => ({
      title: ACTION_LABELS[value],
      value,
    })),
  })
  if (action === undefined) return
  if (action === 'revoke') {
    const confirmed = await ui.dialog.confirm({
      title: 'Revoke share?',
      message: `${grantee} loses access to ${provider} now and requests in flight are cancelled. This cannot be undone; usage so far stays billable.`,
      label: { confirm: 'Revoke' },
    })
    if (confirmed !== true) return
  }
  const updated = await unwrap(
    client.POST('/shares/{shareId}/{action}', {
      params: { path: { shareId: share.id, action } },
    })
  )
  success(
    ui,
    'Share updated',
    `${provider} → ${grantee} is now ${plain(updated.status)}.`
  )
}

async function answerRequest(
  ui: Ui,
  client: ApiClient,
  requests: Page<ShareRequest>,
  providers: readonly Provider[]
): Promise<void> {
  if (requests.items.length === 0) {
    info(ui, 'Requests for access', 'No one is waiting for an answer.')
    return
  }
  const providerById = new Map(
    providers.map((provider) => [provider.id, provider])
  )
  const nameOf = (request: ShareRequest) => {
    const provider = providerById.get(request.provider_id)
    return provider ? providerName(provider) : plain(request.provider_id)
  }
  const groupOf = (request: ShareRequest) =>
    request.group && label(request.group.name, request.group.id)
  const asks = (
    request: ShareRequest,
    name: string,
    group: string | undefined
  ) => {
    const scope = group === undefined ? '' : ` for group ${group}`
    return `${name}${scope} · asked by ${label(request.requester.display_name, request.requester.handle)}`
  }
  const listed = (request: ShareRequest) => {
    const name = shortName(nameOf(request), REQUEST_ROW_PROVIDER_WIDTH)
    const group = groupOf(request)
    const room = REQUEST_ROW_NAMES_WIDTH - Bun.stringWidth(name)
    return asks(request, name, group && shortName(group, room))
  }
  const request = await selectWide(
    ui,
    {
      title: firstPage('Requests for access', requests),
      options: requests.items.map((item) => ({
        title: listed(item),
        value: item,
        description:
          item.message === undefined
            ? termsSummary(item.terms)
            : `“${plain(item.message)}” · ${termsSummary(item.terms)}`,
      })),
    },
    'xlarge'
  )
  if (request === undefined) return
  const requester = label(
    request.requester.display_name,
    request.requester.handle
  )
  const provider = nameOf(request)
  const group = groupOf(request)
  const decision = await selectWide<Decision>(ui, {
    title: asks(request, provider, group),
    options: [
      {
        title: 'Accept',
        value: 'accept',
        description: termsSummary(request.terms),
      },
      {
        title: 'Propose different terms',
        value: 'counter',
        description: 'they must accept them',
      },
      { title: 'Decline', value: 'decline' },
    ],
  })
  const path = { params: { path: { requestId: request.id } } }
  if (decision === 'accept') {
    if (group !== undefined) {
      const confirmed = await ui.dialog.confirm({
        title: 'Share with the whole group?',
        message: `Accepting shares ${provider} with the whole group “${group}”, not just ${requester}: ${termsSummary(request.terms)}.`,
        label: { confirm: 'Share with group' },
      })
      if (confirmed !== true) return
    }
    await unwrap(client.POST('/share-requests/{requestId}/accept', path))
    success(
      ui,
      'Request accepted',
      `${group === undefined ? requester : `Group ${group}`} can now use ${provider}.`
    )
  }
  if (decision === 'decline') {
    await unwrap(client.POST('/share-requests/{requestId}/decline', path))
    success(
      ui,
      'Request declined',
      `Declined ${requester}'s request for ${provider}.`
    )
  }
  if (decision === 'counter') {
    const models =
      providerById.get(request.provider_id)?.models ??
      request.terms.models.map((id) => ({ id }))
    const terms = await pickTerms(ui, models, `Your terms for ${requester}`)
    if (terms === undefined) return
    await unwrap(
      client.POST('/share-requests/{requestId}/counter', {
        ...path,
        body: terms,
      })
    )
    success(
      ui,
      'Terms sent',
      `${requester} will be asked to accept: ${termsSummary(terms)}.`
    )
  }
}

function termsSummary(terms: ShareTerms): string {
  const until = day(terms.ends_at)
  return [
    modelSummary(terms.models.map((id) => ({ id }))),
    terms.usd_limit ? `up to ${usd(terms.usd_limit)}` : 'no USD cap',
    ...(until === undefined ? [] : [`until ${until}`]),
  ].join(' · ')
}

function label(text: string | undefined, fallback: string): string {
  return plain(text, plain(fallback))
}

function providerName(provider: Provider): string {
  return label(provider.display_name, provider.id)
}

// OpenCode cuts a row title at about 60 columns: a long provider or group name would hide who asked.
function shortName(name: string, room: number): string {
  if (Bun.stringWidth(name) <= room) return name
  const words = wholeWordsThatFit(name, room)
  if (words !== undefined) return words
  let kept = ''
  for (const char of name) {
    if (Bun.stringWidth(`${kept}${char}…`) > room) break
    kept += char
  }
  return `${kept}…`
}

function granteeName(grantee: Grantee): string {
  const name = label(grantee.display_name, grantee.id)
  return grantee.type === 'group' ? `group ${name}` : name
}

function firstPage(
  title: string,
  page: Pick<Page<unknown>, 'next_cursor'>
): string {
  return typeof page.next_cursor === 'string'
    ? `${title} (first ${PAGE_LIMIT})`
    : title
}

function info(ui: Ui, title: string, message: string): void {
  ui.toast.show({ title, message, variant: 'info' })
}

function success(ui: Ui, title: string, message: string): void {
  ui.toast.show({ title, message, variant: 'success' })
}
