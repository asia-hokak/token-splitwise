import {
  type ApiClient,
  type components,
  toNano,
  unwrap,
} from '@token-splitwise/sdk'
import { forGroup, pickTerms } from './borrow'
import {
  PAGE_LIMIT,
  type Page,
  count,
  day,
  firstPage,
  info,
  label,
  listAll,
  modelSummary,
  num,
  plain,
  selectWide,
  shortName,
  success,
  usd,
  userName,
  width,
} from './format'
import { rememberLogin } from './logins'
import { fromOpenCode } from './opencode-providers'
import type { CommandContext, SelectOption, Ui } from './tui'

type Provider = components['schemas']['Provider']
type Grantee = components['schemas']['Grantee']
type ApprovalMode = components['schemas']['ApprovalMode']
type Share = components['schemas']['Share']
type ShareStatus = components['schemas']['ShareStatus']
type ShareRequest = components['schemas']['ShareRequest']
type ShareTerms = components['schemas']['ShareTerms']
type ShareUpdate = components['schemas']['ShareUpdate']
type Model = components['schemas']['Model']

type ShareAction = 'modify' | 'pause' | 'resume' | 'revoke'
type Decision = 'accept' | 'counter' | 'decline'

// Mirrors the server's transitions, so the menu never offers a guaranteed 409.
const SHARE_ACTIONS: Record<ShareStatus, readonly ShareAction[]> = {
  scheduled: ['modify', 'revoke'],
  active: ['modify', 'pause', 'revoke'],
  paused: ['modify', 'resume', 'revoke'],
  exhausted: ['modify', 'revoke'],
  expired: [],
  revoked: [],
}
const ACTION_LABELS: Record<ShareAction, string> = {
  modify: 'Modify',
  pause: 'Pause',
  resume: 'Resume',
  revoke: 'Revoke',
}
const REQUEST_ROW_PROVIDER_WIDTH = 24
// OpenCode shows about 60 title columns: provider + " for group " + group + " · asked by" = 60.
const REQUEST_ROW_NAMES_WIDTH = 38
const LIMIT_HINT = 'Most they may spend. Leave blank for no cap.'
const CREDENTIAL_MISSING = 'credential missing — re-enter it in the dashboard'

interface Recipient {
  readonly grantee: Pick<Grantee, 'type' | 'id'>
  readonly name: string
}

/** Without a context (the desktop window) there is no OpenCode credential list to share from. */
export async function lend(
  ui: Ui,
  client: ApiClient,
  context?: CommandContext
): Promise<void> {
  const [providers, shares, requests] = await Promise.all([
    listAll((query) => unwrap(client.GET('/providers', { params: { query } }))),
    listAll((query) => unwrap(client.GET('/shares', { params: { query } }))),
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
  // Only these shares reach manageShare, which indexes SHARE_ACTIONS by status.
  const live = shares.items.filter(
    (share) =>
      Object.hasOwn(SHARE_ACTIONS, share.status) &&
      SHARE_ACTIONS[share.status].length > 0
  )
  const choice = await ui.dialog.select({
    title: 'Lend your providers',
    options: [
      {
        title: 'Share a provider',
        value: 'share' as const,
        description: count(providers.items.length, 'provider'),
      },
      ...(context === undefined
        ? []
        : [
            {
              title: 'Share a provider from OpenCode',
              value: 'opencode' as const,
              description: 'API key or sign-in',
            },
          ]),
      {
        title: 'Your shares',
        value: 'shares' as const,
        description: `${live.length} active, paused, scheduled or exhausted`,
      },
      {
        title: 'Requests for access',
        value: 'requests' as const,
        description: `${num(requests.items.length)} waiting for you`,
      },
    ],
  })
  if (choice === 'share') await shareProvider(ui, client, providers)
  if (choice === 'opencode' && context !== undefined) {
    const picked = await fromOpenCode(ui, client, context, providers.items)
    if (
      picked !== undefined &&
      (await shareWith(ui, client, picked.provider)) &&
      picked.login !== undefined
    )
      await rememberLogin(context.storage, picked.login)
  }
  if (choice === 'shares')
    await manageShare(ui, client, { ...shares, items: live }, providers.items)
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
        ...(item.subscription === true ? ['subscription'] : []),
        plain(item.kind),
        modelSummary(item.models),
      ].join(' · '),
    })),
  })
  if (provider === undefined) return
  await shareWith(ui, client, provider)
}

async function shareWith(
  ui: Ui,
  client: ApiClient,
  provider: Provider
): Promise<boolean> {
  const recipient = await pickRecipient(ui, client, providerName(provider))
  if (recipient === undefined) return false
  const group = recipient.grantee.type === 'group'
  const to = group ? `group ${recipient.name}` : recipient.name
  const terms = await pickTerms(
    ui,
    provider.models,
    `Share ${providerName(provider)} with ${to}`,
    LIMIT_HINT
  )
  if (terms === undefined) return false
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
  if (approval === undefined) return false
  const confirmed = await ui.dialog.confirm({
    title: 'Share provider?',
    message: `Share ${providerName(provider)} with ${to}: ${termsSummary(terms)}, ${
      approval === 'auto' ? 'usable right away' : 'access on request'
    }.${
      provider.credential_set === false
        ? ' Its credential is missing — re-enter it in the dashboard, or their requests will fail.'
        : ''
    }`,
    label: { confirm: 'Share' },
  })
  if (confirmed !== true) return false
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
    `${group ? `Group ${recipient.name}` : recipient.name} can ${approval === 'auto' ? 'now use' : 'now ask for'} ${providerName(provider)}.`
  )
  return true
}

async function pickRecipient(
  ui: Ui,
  client: ApiClient,
  provider: string
): Promise<Recipient | undefined> {
  const [friends, groups] = await Promise.all([
    listAll((query) => unwrap(client.GET('/friends', { params: { query } }))),
    listAll((query) => unwrap(client.GET('/groups', { params: { query } }))),
  ])
  const options: SelectOption<Recipient>[] = [
    ...friends.items.map(({ user }) => ({
      title: userName(user),
      value: {
        grantee: { type: 'user' as const, id: user.id },
        name: userName(user),
      },
      description: `@${plain(user.handle)}`,
      category: 'Friends',
    })),
    ...groups.items.map((group) => ({
      title: label(group.name, group.id),
      value: {
        grantee: { type: 'group' as const, id: group.id },
        name: label(group.name, group.id),
      },
      description: count(group.member_count, 'member'),
      category: 'Groups',
    })),
  ]
  if (options.length === 0) {
    info(
      ui,
      'No one to share with',
      'Add friends or create a group with /friends or on the dashboard first.'
    )
    return undefined
  }
  return ui.dialog.select({
    title: firstPage(`Share ${provider} with`, {
      items: options,
      next_cursor: friends.next_cursor ?? groups.next_cursor,
    }),
    placeholder: 'Search friends and groups',
    options,
  })
}

async function manageShare(
  ui: Ui,
  client: ApiClient,
  shares: Page<Share>,
  providers: readonly Provider[]
): Promise<void> {
  if (shares.items.length === 0) {
    info(ui, 'Your shares', 'You are not sharing anything right now.')
    return
  }
  const share = await selectWide(ui, {
    title: firstPage('Your shares', shares),
    placeholder: 'Search shares',
    options: shares.items.map((item) => ({
      title: `${providerName(item.provider)} → ${granteeName(item.grantee)}`,
      value: item,
      description: `${usd(item.spent)} spent · ${termsSummary(item.terms)}`,
      footer: item.status,
    })),
  })
  if (share === undefined) return
  const provider = providerName(share.provider)
  const grantee = granteeName(share.grantee)
  const action = await ui.dialog.select({
    title: `${provider} → ${grantee} (${share.status})`,
    options: SHARE_ACTIONS[share.status].map((value) => ({
      title: ACTION_LABELS[value],
      value,
    })),
  })
  if (action === undefined) return
  if (action === 'modify') {
    const models =
      providers.find((item) => item.id === share.provider.id)?.models ??
      share.terms.models.map((id) => ({ id }))
    await modifyShare(ui, client, share, models, `${provider} → ${grantee}`)
    return
  }
  if (action === 'revoke') {
    const confirmed = await ui.dialog.confirm({
      title: 'Revoke share?',
      message: `${grantee} loses access to ${provider} now and requests in flight are cancelled. This cannot be undone; usage so far stays billable.`,
      label: { confirm: 'Revoke' },
      danger: true,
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

async function modifyShare(
  ui: Ui,
  client: ApiClient,
  share: Share,
  models: readonly Model[],
  name: string
): Promise<void> {
  const terms = await pickTerms(
    ui,
    models,
    `Modify ${name}`,
    LIMIT_HINT,
    share.terms,
    true
  )
  if (terms === undefined) return
  const body = changedTerms(share.terms, terms)
  if (Object.keys(body).length === 0) {
    info(ui, 'Nothing changed', `${name} keeps its terms.`)
    return
  }
  const confirmed = await ui.dialog.confirm({
    title: 'Modify share?',
    message: `${name}: ${termsSummary(terms)}. Tighter limits apply to new requests immediately.`,
    label: { confirm: 'Save changes' },
  })
  if (confirmed !== true) return
  const updated = await unwrap(
    client.PATCH('/shares/{shareId}', {
      params: { path: { shareId: share.id } },
      body,
    })
  )
  success(
    ui,
    'Share updated',
    `${name} is now ${plain(updated.status)}: ${termsSummary(updated.terms)}.`
  )
}

// Only what changed: an empty PATCH still notifies every grantee, and request_limit and
// max_output_tokens, which these prompts never ask for, must stay as they are.
function changedTerms(before: ShareTerms, after: ShareTerms): ShareUpdate {
  const nanos = (terms: ShareTerms) =>
    terms.usd_limit && toNano(terms.usd_limit)
  const sameModels =
    after.models.length === before.models.length &&
    after.models.every((model) => before.models.includes(model))
  return {
    ...(after.ends_at !== before.ends_at && { ends_at: after.ends_at }),
    ...(!sameModels && { models: after.models }),
    ...(nanos(after) !== nanos(before) && {
      usd_limit: after.usd_limit ?? null,
    }),
  }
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
    return `${name}${forGroup(group)} · asked by ${userName(request.requester)}`
  }
  const listed = (request: ShareRequest) => {
    const name = shortName(nameOf(request), REQUEST_ROW_PROVIDER_WIDTH)
    const group = groupOf(request)
    const room = REQUEST_ROW_NAMES_WIDTH - width(name)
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
  const requester = userName(request.requester)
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
    const confirmed = await ui.dialog.confirm({
      title: `Decline ${requester}'s request?`,
      message: `${requester} is notified and gets no share of ${provider}${forGroup(group)}. They can ask again.`,
      label: { confirm: 'Decline request' },
      danger: true,
    })
    if (confirmed !== true) return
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
    const terms = await pickTerms(
      ui,
      models,
      `Your terms for ${requester}`,
      LIMIT_HINT
    )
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

function providerName(provider: Pick<Provider, 'id' | 'display_name'>): string {
  return label(provider.display_name, provider.id)
}

function granteeName(grantee: Grantee): string {
  const name = label(grantee.display_name, grantee.id)
  return grantee.type === 'group' ? `group ${name}` : name
}
