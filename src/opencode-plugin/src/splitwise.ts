import {
  type ApiClient,
  ApiError,
  type Money,
  type components,
  formatAmount,
  toNano,
  unwrap,
} from '@token-splitwise/sdk'
import { CommandError } from './errors'
import {
  UNKNOWN_AMOUNT,
  day,
  label,
  parseUsd,
  plain,
  selectWide,
  usd,
} from './format'
import type { SelectOption, Ui } from './tui'

type BalanceSummary = components['schemas']['BalanceSummary']
type Settlement = components['schemas']['Settlement']
type TokenUsage = components['schemas']['TokenUsage']
type UsageEvent = components['schemas']['UsageEvent']
type UserRef = components['schemas']['UserRef']

type View = (ui: Ui, client: ApiClient) => Promise<void>

interface Debt {
  readonly userId: string
  readonly name: string
  readonly owed: bigint
}

export const LIST_LIMIT = 50
export const AWAITING_YOU = 'Waiting for your confirmation'
const TITLE = 'Splitwise'

export async function splitwise(ui: Ui, client: ApiClient): Promise<void> {
  const view = await ui.dialog.select<View>({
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
        title: 'Settle up',
        value: settleUp,
        description: 'Record a payment to a friend',
      },
      {
        title: 'Settlements',
        value: showSettlements,
        description: 'Confirm payments to you, and history',
      },
    ],
  })
  if (view !== undefined) await view(ui, client)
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
    ui.toast.show({
      title: 'Expenses',
      message: 'No usage yet.',
      variant: 'info',
    })
    return
  }
  const details = await selectWide(
    ui,
    {
      title: listTitle('Recent expenses', page.next_cursor),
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
    ui.toast.show({
      title: 'Settle up',
      message:
        'You do not owe any friend. Settle group balances on the dashboard.',
      variant: 'info',
    })
    return
  }
  const debt = await ui.dialog.select({
    title: 'Settle up with',
    options: owing.map((item) => ({
      title: item.name,
      value: item,
      description: `you owe ${usd(item.owed)}`,
    })),
  })
  if (debt === undefined) return
  const typed = await ui.dialog.prompt({
    title: `Pay ${debt.name}`,
    description: `You owe ${usd(debt.owed)}. Enter the amount you paid.`,
    placeholder: formatAmount(debt.owed),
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
    message: `Record that you paid ${debt.name} ${usd(amount)}? Balances change only after ${debt.name} confirms.`,
    label: { confirm: 'Record payment' },
  })
  if (confirmed !== true) return
  const settlement = await unwrap(
    client.POST('/settlements', {
      params: { header: { 'Idempotency-Key': crypto.randomUUID() } },
      body: { to_user_id: debt.userId, amount },
    })
  ).catch((error: unknown) => {
    // Removing a friend keeps the balance, but the server takes payments only between friends (404).
    if (error instanceof ApiError && error.status === 404)
      throw new CommandError(
        `You can record a payment only to a friend. Add ${debt.name} as a friend again on the dashboard, then settle up.`
      )
    throw error
  })
  ui.toast.show({
    title: 'Payment recorded',
    message: `Recorded ${usd(settlement.amount)} paid to ${debt.name}. Balances change once ${debt.name} confirms.`,
    variant: 'success',
  })
}

async function showSettlements(ui: Ui, client: ApiClient): Promise<void> {
  const [me, page] = await Promise.all([
    unwrap(client.GET('/me')),
    unwrap(
      client.GET('/settlements', { params: { query: { limit: LIST_LIMIT } } })
    ),
  ])
  if (page.items.length === 0) {
    ui.toast.show({
      title: 'Settlements',
      message: 'No settlements yet.',
      variant: 'info',
    })
    return
  }
  const picked = await selectWide(
    ui,
    {
      title: listTitle('Settlements', page.next_cursor),
      options: settlementChoices(page.items, me.id),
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
  await unwrap(
    client.POST('/settlements/{settlementId}/{decision}', {
      params: { path: { settlementId: picked.id, decision } },
    })
  )
  ui.toast.show({
    title: 'Settlements',
    message:
      decision === 'confirm'
        ? `Confirmed: ${from} paid you ${amount}.`
        : `Rejected ${from}'s payment of ${amount}.`,
    variant: 'success',
  })
}

function listTitle(title: string, nextCursor: string | null | undefined) {
  return typeof nextCursor === 'string'
    ? `${title} (first ${LIST_LIMIT}; the dashboard has the rest)`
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
      `${summary.unresolved_count} unresolved usage event(s) are not counted until they are priced.`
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
    if (type === 'group') lines.push('Settle group balances on the dashboard.')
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
    if (counterparty.type !== 'user' || nano === undefined || nano >= 0n) {
      return []
    }
    const name = label(counterparty.display_name, counterparty.id)
    return [{ userId: counterparty.id, name, owed: -nano }]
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
    details.push(event.outcome.replace('_', ' '))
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
  if (tokens === undefined) return 'token counts missing'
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
  myId: string
): SelectOption<Settlement>[] {
  const waiting = settlements.filter((item) => awaitsMe(item, myId))
  const rest = settlements.filter((item) => !awaitsMe(item, myId))
  return [...waiting, ...rest].map((item) => settlementChoice(item, myId))
}

function settlementChoice(
  settlement: Settlement,
  myId: string
): SelectOption<Settlement> {
  const amount = usd(settlement.amount)
  const incoming = settlement.to.id === myId
  const status =
    settlement.status !== 'pending'
      ? settlement.status
      : incoming
        ? 'confirm or reject'
        : 'awaiting confirmation'
  const note = plain(settlement.note)
  return {
    title: incoming
      ? `${amount} from ${person(settlement.from)}`
      : `${amount} to ${person(settlement.to)}`,
    value: settlement,
    description: note === '' ? status : `${status} · ${note}`,
    footer: day(settlement.resolved_at ?? settlement.created_at),
    category: awaitsMe(settlement, myId) ? AWAITING_YOU : 'History',
  }
}
