import {
  type ApiClient,
  ApiError,
  type Money,
  type Notification,
  type components,
  formatAmount,
  toNano,
  unwrap,
} from '@token-splitwise/sdk'
import { CommandError } from './errors'
import {
  type Page,
  UNKNOWN_AMOUNT,
  day,
  firstPage,
  info,
  isRecord,
  label,
  listAll,
  num,
  parseUsd,
  plain,
  selectWide,
  success,
  usd,
  userName,
} from './format'
import { notificationText } from './notifier'
import { SETTINGS, SETTINGS_OPTION } from './settings'
import type { SelectOption, Ui } from './tui'

type BalanceSummary = components['schemas']['BalanceSummary']
type Settlement = components['schemas']['Settlement']
type TokenUsage = components['schemas']['TokenUsage']
type UsageEvent = components['schemas']['UsageEvent']
type UserRef = components['schemas']['UserRef']

type View = (ui: Ui, client: ApiClient) => Promise<void>

interface Debt {
  readonly id: string
  readonly name: string
  readonly owed: bigint
  readonly group: boolean
}

export const LIST_LIMIT = 50
export const ACTIVITY_PAGES = 4
export const AWAITING_YOU = 'Waiting for your confirmation'
const TITLE = 'Splitwise'

export async function splitwise(
  ui: Ui,
  client: ApiClient
): Promise<typeof SETTINGS | undefined> {
  const view = await ui.dialog.select<View | typeof SETTINGS>({
    title: TITLE,
    options: [
      {
        title: 'Balances',
        value: showBalances,
        description: 'What you owe and are owed',
      },
      {
        title: 'Expenses',
        value: showExpenses,
        description: 'Recent usage with tokens and pricing',
      },
      {
        title: 'Activity',
        value: showActivity,
        description: 'Recent notifications, newest first',
      },
      {
        title: 'Settle up',
        value: settleUp,
        description: 'Record a payment to a friend or group',
      },
      {
        title: 'Settlements',
        value: showSettlements,
        description: 'Confirm payments to you, and history',
      },
      SETTINGS_OPTION,
    ],
  })
  if (view === SETTINGS) return SETTINGS
  if (view !== undefined) await view(ui, client)
  return undefined
}

async function showBalances(ui: Ui, client: ApiClient): Promise<void> {
  const summary = await unwrap(client.GET('/balances'))
  await ui.dialog.alert({ title: 'Balances', message: balanceMessage(summary) })
}

async function showExpenses(ui: Ui, client: ApiClient): Promise<void> {
  const [me, page] = await Promise.all([
    unwrap(client.GET('/me')),
    unwrap(client.GET('/usage', { params: { query: { limit: LIST_LIMIT } } })),
  ])
  if (page.items.length === 0) {
    info(ui, 'Expenses', 'No usage yet.')
    return
  }
  const details = await selectWide(
    ui,
    {
      title: listTitle('Recent expenses', page),
      placeholder: 'Search by model or person',
      options: page.items.map((event) => usageChoice(event, me.id)),
    },
    'xlarge'
  )
  if (details !== undefined) {
    await ui.dialog.alert({ title: 'Expense', message: details })
  }
}

async function settleUp(ui: Ui, client: ApiClient): Promise<void> {
  const owing = debts(await unwrap(client.GET('/balances')))
  if (owing.length === 0) {
    info(ui, 'Settle up', 'You do not owe any friend or group.')
    return
  }
  const debt = await ui.dialog.select({
    title: 'Settle up with',
    options: owing.map((item) => ({
      title: item.name,
      value: item,
      description: `${item.group ? 'group · ' : ''}you owe ${usd(item.owed)}`,
    })),
  })
  if (debt === undefined) return
  const payee = debt.group
    ? await groupMember(ui, client, debt)
    : { id: debt.id, name: debt.name }
  if (payee === undefined) return
  const where = debt.group ? ` in ${debt.name}` : ''
  const typed = await ui.dialog.prompt({
    title: `Pay ${payee.name}${where}`,
    description: `You owe ${usd(debt.owed)}${where}. Enter the amount you paid ${payee.name}.`,
    // A group's net is not owed to any one member, so it is no amount to suggest.
    ...(!debt.group && { placeholder: formatAmount(debt.owed) }),
  })
  if (typed === undefined) return
  const amount = parseUsd(typed)
  if (amount === undefined) {
    throw new CommandError(
      'Enter an amount above $0 such as 5 or 12.50, with at most 9 decimal places.'
    )
  }
  const confirmed = await ui.dialog.confirm({
    title: 'Settle up',
    message: `Record that you paid ${payee.name} ${usd(amount)}${where}? Balances change only after ${payee.name} confirms.`,
    label: { confirm: 'Record payment' },
  })
  if (confirmed !== true) return
  const settlement = await unwrap(
    client.POST('/settlements', {
      params: { header: { 'Idempotency-Key': crypto.randomUUID() } },
      body: {
        to_user_id: payee.id,
        ...(debt.group && { group_id: debt.id }),
        amount,
      },
    })
  ).catch((error: unknown) => {
    if (error instanceof ApiError && error.status === 404)
      throw new CommandError(
        debt.group
          ? `You can't pay ${payee.name}${where} anymore: they're not in it and your balance with them there is settled.`
          : `You can't pay ${payee.name} anymore: you're not friends and your balance with them is settled.`
      )
    throw error
  })
  success(
    ui,
    'Payment recorded',
    `Recorded ${usd(settlement.amount)} paid to ${payee.name}${where}. Balances change once ${payee.name} confirms.`
  )
}

async function groupMember(
  ui: Ui,
  client: ApiClient,
  group: Debt
): Promise<{ id: string; name: string } | undefined> {
  const [me, page] = await Promise.all([
    unwrap(client.GET('/me')),
    listAll((query) =>
      unwrap(
        client.GET('/groups/{groupId}/members', {
          params: { path: { groupId: group.id }, query },
        })
      )
    ),
  ])
  const others = page.items.filter(({ user }) => user.id !== me.id)
  if (others.length === 0) {
    info(ui, 'Settle up', 'No one else is in this group.')
    return undefined
  }
  return ui.dialog.select({
    title: firstPage(`Pay whom in ${group.name}?`, { ...page, items: others }),
    options: others.map(({ user }) => ({
      title: userName(user),
      value: { id: user.id, name: userName(user) },
      description: `@${plain(user.handle)}`,
    })),
  })
}

async function showSettlements(ui: Ui, client: ApiClient): Promise<void> {
  const [me, page, groups] = await Promise.all([
    unwrap(client.GET('/me')),
    listAll(
      (query) => unwrap(client.GET('/settlements', { params: { query } })),
      LIST_LIMIT
    ),
    listAll((query) => unwrap(client.GET('/groups', { params: { query } }))),
  ])
  if (page.items.length === 0) {
    info(ui, 'Settlements', 'No settlements yet.')
    return
  }
  const picked = await selectWide(
    ui,
    {
      title: listTitle('Settlements', page),
      options: settlementChoices(
        page.items,
        me.id,
        new Map(groups.items.map((group) => [group.id, group.name]))
      ),
    },
    'xlarge'
  )
  if (picked === undefined || !awaitsMe(picked, me.id)) return
  const from = person(picked.from)
  const amount = usd(picked.amount)
  const decision = await ui.dialog.select({
    title: `${from} says they paid you ${amount}`,
    options: [
      {
        title: 'Confirm',
        value: 'confirm' as const,
        description: 'I received it',
      },
      { title: 'Reject', value: 'reject' as const, description: 'I did not' },
    ],
  })
  if (decision === undefined) return
  if (decision === 'reject') {
    const confirmed = await ui.dialog.confirm({
      title: `Reject ${from}'s payment of ${amount}?`,
      message: `Balances stay as they are and ${from} is notified. This cannot be undone.`,
      label: { confirm: 'Reject payment' },
      danger: true,
    })
    if (confirmed !== true) return
  }
  await unwrap(
    client.POST('/settlements/{settlementId}/{decision}', {
      params: { path: { settlementId: picked.id, decision } },
    })
  )
  success(
    ui,
    'Settlements',
    decision === 'confirm'
      ? `Confirmed: ${from} paid you ${amount}.`
      : `Rejected ${from}'s payment of ${amount}.`
  )
}

async function showActivity(ui: Ui, client: ApiClient): Promise<void> {
  const { items, next_cursor } = await listAll(
    (query) => unwrap(client.GET('/notifications', { params: { query } })),
    LIST_LIMIT,
    ACTIVITY_PAGES
  )
  if (items.length === 0) {
    info(ui, 'Activity', 'No notifications yet.')
    return
  }
  const details = await selectWide(
    ui,
    {
      title:
        typeof next_cursor === 'string'
          ? `Activity (latest ${items.length}; the dashboard has the rest)`
          : 'Activity',
      placeholder: 'Search notifications',
      options: items.map(activityChoice),
    },
    'xlarge'
  )
  if (details !== undefined) {
    await ui.dialog.alert({ title: 'Activity', message: details })
  }
}

export function activityChoice(
  notification: Notification
): SelectOption<string> {
  const { title, body } = notificationText(notification)
  const footer = day(notification.created_at)
  return {
    title,
    value: [title, footer, body].filter(Boolean).join('\n'),
    ...(body !== '' && { description: body }),
    footer,
  }
}

function listTitle(title: string, page: Page<unknown>) {
  return typeof page.next_cursor === 'string'
    ? `${title} (first ${page.items.length}; the dashboard has the rest)`
    : title
}

function nanoOf(money: Money | undefined): bigint | undefined {
  if (money === undefined) return undefined
  try {
    return toNano(money)
  } catch {
    return undefined
  }
}

function net(money: Money): string {
  const nano = nanoOf(money)
  if (nano === undefined) return UNKNOWN_AMOUNT
  if (nano > 0n) return `you are owed ${usd(nano)}`
  if (nano < 0n) return `you owe ${usd(-nano)}`
  return 'settled up'
}

function person(user: UserRef): string {
  return plain(user.display_name, plain(user.handle, 'someone'))
}

export function balanceMessage(summary: BalanceSummary): string {
  const lines = [
    `Total balance: ${net(summary.total)}`,
    `You owe: ${usd(summary.you_owe)}`,
    `You are owed: ${usd(summary.you_are_owed)}`,
  ]
  if (summary.unresolved_count > 0) {
    lines.push(
      `${num(summary.unresolved_count)} unresolved usage event(s) are not counted until they are priced.`
    )
  }
  const sections = [
    ['Friends', 'user'],
    ['Groups', 'group'],
  ] as const
  for (const [heading, type] of sections) {
    const entries = summary.entries.filter(
      (entry) => entry.counterparty.type === type
    )
    if (entries.length === 0) continue
    lines.push('', heading)
    for (const { counterparty, net: balance } of entries) {
      const name = label(counterparty.display_name, counterparty.id)
      lines.push(`  ${name}: ${net(balance)}`)
    }
  }
  if (summary.entries.length === 0) {
    lines.push(
      '',
      nanoOf(summary.total) === 0n
        ? 'You are all settled up.'
        : 'No balances with friends or groups yet.'
    )
  }
  return lines.join('\n')
}

function debts(summary: BalanceSummary): Debt[] {
  return summary.entries.flatMap(({ counterparty, net: balance }) => {
    const nano = nanoOf(balance)
    if (nano === undefined || nano >= 0n) return []
    const name = label(counterparty.display_name, counterparty.id)
    const group = counterparty.type === 'group'
    return [{ id: counterparty.id, name, owed: -nano, group }]
  })
}

export function usageChoice(
  event: UsageEvent,
  myId: string
): SelectOption<string> {
  const [category, party] = event.own_resource
    ? ['Your own providers', 'your own provider, no debt']
    : event.borrower.id === myId
      ? ['You borrowed', `borrowed from ${person(event.lender)}`]
      : ['You lent', `lent to ${person(event.borrower)}`]
  const details = [party, pricingStatus(event), tokenSummary(event.tokens)]
  // First and short: a row too wide for the dialog loses its last details.
  if (event.subscription_equivalent) {
    details.unshift('API-equivalent, not spend')
  }
  if (event.outcome !== undefined && event.outcome !== 'completed') {
    details.push(plain(event.outcome.replace('_', ' ')))
  }
  const title = `${plain(event.model, 'unknown model')} · ${cost(event)}`
  const footer = day(event.occurred_at)
  return {
    title,
    value: [title, footer ?? '', ...details].join('\n'),
    description: details.join(' · '),
    footer,
    category,
  }
}

function cost(event: UsageEvent): string {
  const nano = nanoOf(event.cost)
  return event.resolution === 'resolved' && nano !== undefined
    ? usd(nano)
    : 'unresolved'
}

function pricingStatus(event: UsageEvent): string {
  if (event.resolution === 'unresolved_usage') return 'usage not reported'
  if (event.resolution === 'unresolved_pricing') return 'no official price yet'
  if (event.pricing === undefined) return 'priced'
  return `priced from ${plain(event.pricing.source)} ${plain(event.pricing.version)}`
}

function tokenSummary(tokens: TokenUsage | undefined): string {
  if (!isRecord(tokens)) return 'token counts missing'
  const counts: [string, number][] = [
    ['input', tokens.input],
    ['output', tokens.output],
    ['cache read', tokens.cache_read],
    ['cache write', tokens.cache_write],
    ['reasoning', tokens.reasoning],
    ...Object.entries(tokens.other ?? {}).map(
      ([unit, count]): [string, number] => [plain(unit, 'other'), count]
    ),
  ]
  const shown = counts
    .filter(([, count]) => Number.isSafeInteger(count) && count > 0)
    .map(([label, count]) => `${label} ${count.toLocaleString('en-US')}`)
  return shown.length === 0 ? '0 tokens' : shown.join(', ')
}

function awaitsMe(settlement: Settlement, myId: string): boolean {
  return settlement.status === 'pending' && settlement.to.id === myId
}

export function settlementChoices(
  settlements: readonly Settlement[],
  myId: string,
  groupNames: ReadonlyMap<string, string>
): SelectOption<Settlement>[] {
  const waiting = settlements.filter((item) => awaitsMe(item, myId))
  const rest = settlements.filter((item) => !awaitsMe(item, myId))
  return [...waiting, ...rest].map((item) =>
    settlementChoice(item, myId, groupNames)
  )
}

function settlementChoice(
  settlement: Settlement,
  myId: string,
  groupNames: ReadonlyMap<string, string>
): SelectOption<Settlement> {
  const amount = usd(settlement.amount)
  const incoming = settlement.to.id === myId
  const status =
    settlement.status !== 'pending'
      ? plain(settlement.status)
      : incoming
        ? 'confirm or reject'
        : 'awaiting confirmation'
  const groupName = groupNames.get(settlement.group_id ?? '')
  const details = [
    status,
    settlement.group_id === undefined
      ? ''
      : groupName === undefined
        ? "A group you're not in"
        : `Group: ${label(groupName, settlement.group_id)}`,
    plain(settlement.note),
  ]
  return {
    title: incoming
      ? `${amount} from ${person(settlement.from)}`
      : `${amount} to ${person(settlement.to)}`,
    value: settlement,
    description: details.filter(Boolean).join(' · '),
    footer: day(settlement.resolved_at ?? settlement.created_at),
    category: awaitsMe(settlement, myId) ? AWAITING_YOU : 'History',
  }
}
