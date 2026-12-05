import type { Notification, components } from '@token-splitwise/sdk'
import { describe, expect, test } from 'bun:test'
import { selectWide } from './format'
import { notificationText } from './notifier'
import {
  ACTIVITY_PAGES,
  AWAITING_YOU,
  LIST_LIMIT,
  activityChoice,
  balanceMessage,
  settlementChoices,
  splitwise,
  usageChoice,
} from './splitwise'
import {
  ENV,
  HOSTILE,
  LONGEST_NAME,
  NOT_NUMBERS,
  columnsThrough,
  expectNeutralised,
  fakeContext,
  onePerPage,
  posts,
  stubFetch,
} from './test-support'
import { runCommand } from './tui'

type BalanceSummary = components['schemas']['BalanceSummary']
type Group = components['schemas']['Group']
type Settlement = components['schemas']['Settlement']
type UsageEvent = components['schemas']['UsageEvent']

const RLO = String.fromCodePoint(0x202e)
const ME = 'u_me'
const me = { id: ME, handle: 'me', display_name: 'Me' }
const bob = { id: 'u_bob', handle: 'bob', display_name: 'Bob' }
const carol = { id: 'u_carol', handle: 'carol', display_name: 'Carol' }
const usd = (amount: string) => ({ amount, currency: 'USD' as const })

const summary: BalanceSummary = {
  total: usd('-1.000000001'),
  you_owe: usd('2.250000001'),
  you_are_owed: usd('1.25'),
  unresolved_count: 2,
  entries: [
    {
      counterparty: { type: 'user', id: bob.id, display_name: 'Bob' },
      net: usd('1.25'),
    },
    {
      counterparty: { type: 'user', id: carol.id, display_name: 'Carol' },
      net: usd('-0.004125'),
    },
    {
      counterparty: { type: 'group', id: 'g_1', display_name: 'Alpha team' },
      net: usd('-2.245875001'),
    },
    { counterparty: { type: 'group', id: 'g_2' }, net: usd('0') },
  ],
}

function usage(overrides: Partial<UsageEvent> = {}): UsageEvent {
  return {
    id: 'ue_1',
    occurred_at: '2026-12-03T09:30:00Z',
    share_id: 'sh_1',
    provider_id: 'prov_1',
    model: 'claude-sonnet-4-5',
    borrower: me,
    lender: bob,
    tokens: {
      input: 1200,
      output: 300,
      cache_read: 4000,
      cache_write: 0,
      reasoning: 50,
    },
    cost: usd('0.004125'),
    pricing: { source: 'anthropic.com/pricing', version: '2026-11-01' },
    resolution: 'resolved',
    own_resource: false,
    subscription_equivalent: false,
    outcome: 'completed',
    ...overrides,
  }
}

function settlement(overrides: Partial<Settlement> = {}): Settlement {
  return {
    id: 'st_1',
    from: bob,
    to: me,
    amount: usd('1.25'),
    status: 'pending',
    created_at: '2026-12-03T10:00:00Z',
    ...overrides,
  }
}

const alpha: Group = {
  id: 'g_1',
  name: 'Alpha team',
  member_count: 2,
  my_role: 'member',
  created_at: '2026-01-01T00:00:00Z',
}

function notice(id: string, extra: Partial<Notification> = {}): Notification {
  return {
    id,
    kind: 'settlement_proposed',
    title: 'Payment to confirm',
    body: 'Bob says they paid you 1.25 USD. Confirm or reject it.',
    created_at: '2026-12-03T10:00:00Z',
    ...extra,
  }
}

interface Fixture {
  balances?: BalanceSummary
  usage?: UsageEvent[]
  settlements?: Settlement[]
  members?: (typeof me)[]
  groups?: Group[]
  paged?: boolean
  notifications?: (cursor: string | null) => {
    items: Notification[]
    next_cursor: string | null
  }
  nextCursor?: string | null
  onPost?: (request: Request) => Response
}

function server({
  balances = summary,
  usage: events = [],
  settlements = [],
  members = [me, bob],
  groups = [alpha],
  paged = false,
  notifications = () => ({ items: [], next_cursor: null }),
  nextCursor = null,
  onPost = (request) =>
    Response.json(settlement({ status: 'confirmed' }), {
      status: request.url.endsWith('/settlements') ? 201 : 200,
    }),
}: Fixture = {}) {
  return stubFetch((request) => {
    const route = `${request.method} ${new URL(request.url).pathname}`
    if (route === 'GET /api/me')
      return Response.json({ ...me, created_at: '2026-01-01T00:00:00Z' })
    if (route === 'GET /api/balances') return Response.json(balances)
    if (route === 'GET /api/usage')
      return Response.json({ items: events, next_cursor: nextCursor })
    const list = (items: unknown[]) =>
      paged
        ? onePerPage(request, items)
        : Response.json({ items, next_cursor: null })
    if (route === 'GET /api/settlements')
      return paged
        ? list(settlements)
        : Response.json({ items: settlements, next_cursor: nextCursor })
    if (route === 'GET /api/groups') return list(groups)
    if (route === `GET /api/groups/${alpha.id}/members`)
      return list(
        members.map((user) => ({
          user,
          role: 'member',
          joined_at: '2026-01-01T00:00:00Z',
        }))
      )
    if (route === 'GET /api/notifications')
      return Response.json(
        notifications(new URL(request.url).searchParams.get('cursor'))
      )
    if (request.method === 'POST') return onPost(request)
    return Response.json(
      { error: { code: 'not_found', message: 'not found' } },
      { status: 404 }
    )
  })
}

describe('balanceMessage', () => {
  test('shows exact decimals, per friend and per group, and the unresolved count', () => {
    expect(balanceMessage(summary)).toBe(
      [
        'Total balance: you owe $1.000000001',
        'You owe: $2.250000001',
        'You are owed: $1.25',
        '2 unresolved usage event(s) are not counted until they are priced.',
        '',
        'Friends',
        '  Bob: you are owed $1.25',
        '  Carol: you owe $0.004125',
        '',
        'Groups',
        '  Alpha team: you owe $2.245875001',
        '  g_2: settled up',
      ].join('\n')
    )
  })

  test('a 10-digit balance is shown in full', () => {
    const large = {
      ...summary,
      total: usd('9223372036.854775807'),
      entries: [],
    }
    expect(balanceMessage(large).split('\n')[0]).toBe(
      'Total balance: you are owed $9,223,372,036.854775807'
    )
  })

  test('shows an unresolved count that is not a number as ?, or not at all', () => {
    const line = (unresolved_count: unknown) =>
      balanceMessage({
        ...summary,
        unresolved_count: unresolved_count as number,
      }).split('\n')[3]

    expect(line(true)).toBe(
      '? unresolved usage event(s) are not counted until they are priced.'
    )
    expect(line([7])).toBe(
      '? unresolved usage event(s) are not counted until they are priced.'
    )
    for (const bad of NOT_NUMBERS)
      expect(line(bad)).not.toMatch(/aGk=|NaN|null|object|true|^7/)
  })

  test('an empty settled ledger says so', () => {
    const empty = {
      total: usd('0'),
      you_owe: usd('0'),
      you_are_owed: usd('0'),
      unresolved_count: 0,
      entries: [],
    }
    expect(balanceMessage(empty)).toBe(
      'Total balance: settled up\nYou owe: $0.00\nYou are owed: $0.00\n\nYou are all settled up.'
    )
  })

  test('no entries with a non-zero total keeps the no-balances line', () => {
    const pending = { ...summary, entries: [] }
    expect(balanceMessage(pending).split('\n').at(-1)).toBe(
      'No balances with friends or groups yet.'
    )
  })

  test('a malformed amount is shown as unknown, never as zero', () => {
    const broken = {
      ...summary,
      total: { amount: '1e3', currency: 'USD' as const },
    }
    expect(balanceMessage(broken).split('\n')[0]).toBe(
      'Total balance: an unknown amount'
    )
  })

  test('server names are cleaned and bounded', () => {
    const name = `${RLO}Evil\u001b[2J${'x'.repeat(300)}`
    const hostile = {
      ...summary,
      entries: [
        {
          counterparty: {
            type: 'user' as const,
            id: 'u_x',
            display_name: name,
          },
          net: usd('1'),
        },
      ],
    }
    const line = balanceMessage(hostile)
      .split('\n')
      .find((text) => text.startsWith('  '))!
    expect(line).not.toContain(RLO)
    expect(line).not.toContain('\u001b')
    expect(line.length).toBeLessThan(240)
  })
})

describe('usageChoice', () => {
  test('shows model, exact cost, token categories and pricing source', () => {
    expect(usageChoice(usage(), ME)).toMatchObject({
      title: 'claude-sonnet-4-5 · $0.004125',
      description:
        'borrowed from Bob · priced from anthropic.com/pricing 2026-11-01 · input 1,200, output 300, cache read 4,000, reasoning 50',
      footer: '2026-12-03 09:30 UTC',
      category: 'You borrowed',
    })
  })

  test('missing pricing is unresolved, never $0', () => {
    const choice = usageChoice(
      usage({
        resolution: 'unresolved_pricing',
        cost: undefined,
        pricing: undefined,
      }),
      ME
    )
    expect(choice.title).toBe('claude-sonnet-4-5 · unresolved')
    expect(choice.description).toContain('no official price yet')
  })

  test('missing usage is unresolved even if a cost is present', () => {
    const choice = usageChoice(
      usage({
        resolution: 'unresolved_usage',
        tokens: undefined,
        cost: usd('0'),
      }),
      ME
    )
    expect(choice.title).toBe('claude-sonnet-4-5 · unresolved')
    expect(choice.description).toBe(
      'borrowed from Bob · usage not reported · token counts missing'
    )
  })

  test('labels lent, own-resource and subscription-equivalent usage', () => {
    expect(
      usageChoice(usage({ borrower: carol, lender: me }), ME)
    ).toMatchObject({
      category: 'You lent',
      description: expect.stringMatching(/^lent to Carol · /),
    })
    const own = usageChoice(
      usage({
        borrower: me,
        lender: me,
        own_resource: true,
        subscription_equivalent: true,
        outcome: 'upstream_error',
      }),
      ME
    )
    expect(own.category).toBe('Your own providers')
    expect(own.description).toMatch(
      /^API-equivalent, not spend · your own provider, no debt · .* · upstream error$/
    )
  })

  test('marks subscription-equivalent usage before the other details', () => {
    expect(
      usageChoice(usage({ subscription_equivalent: true }), ME).description
    ).toBe(
      'API-equivalent, not spend · borrowed from Bob · priced from anthropic.com/pricing 2026-11-01 · input 1,200, output 300, cache read 4,000, reasoning 50'
    )
  })

  test('keeps the subscription marker when a long row is cut', async () => {
    const { ctx, shown } = fakeContext([undefined])
    const lender = { ...bob, display_name: LONGEST_NAME }
    const options = [
      usage({ model: 'ts-mock-priced', cost: usd('0.002368') }),
      usage({
        model: 'us.anthropic.claude-sonnet-4-5-20250929-v1:0',
        cost: usd('123456.123456789'),
      }),
    ].map((event) =>
      usageChoice({ ...event, lender, subscription_equivalent: true }, ME)
    )

    await selectWide(ctx.ui, { title: 'Recent expenses', options }, 'xlarge')

    expect(shown[0]?.options?.map((o) => o.description)).toEqual([
      'API-equivalent, not spend',
      'API-equivalent, not spend',
    ])
  })
})

describe('settlementChoices', () => {
  test('puts payments awaiting my confirmation first, then history', () => {
    const outgoing = settlement({
      id: 'st_out',
      from: me,
      to: carol,
      amount: usd('0.5'),
      note: 'lunch\u0007',
    })
    const done = settlement({
      id: 'st_done',
      status: 'confirmed',
      resolved_at: '2026-12-03T12:00:00Z',
    })
    const choices = settlementChoices(
      [outgoing, done, settlement()],
      ME,
      new Map()
    )

    expect(
      choices.map(({ title, description, footer, category }) => ({
        title,
        description,
        footer,
        category,
      }))
    ).toEqual([
      {
        title: '$1.25 from Bob',
        description: 'confirm or reject',
        footer: '2026-12-03 10:00 UTC',
        category: AWAITING_YOU,
      },
      {
        title: '$0.50 to Carol',
        description: 'awaiting confirmation · lunch',
        footer: '2026-12-03 10:00 UTC',
        category: 'History',
      },
      {
        title: '$1.25 from Bob',
        description: 'confirmed',
        footer: '2026-12-03 12:00 UTC',
        category: 'History',
      },
    ])
  })

  test('names the group a payment was made in, as the dashboard does', () => {
    const choices = settlementChoices(
      [
        settlement({ group_id: alpha.id, note: 'pizza' }),
        settlement({ id: 'st_gone', group_id: 'g_gone', status: 'confirmed' }),
      ],
      ME,
      new Map([[alpha.id, alpha.name]])
    )

    expect(choices.map((choice) => choice.description)).toEqual([
      'confirm or reject · Group: Alpha team · pizza',
      "confirmed · A group you're not in",
    ])
  })

  test('keeps the amount in view when the other person has the longest name', () => {
    const long = { ...bob, display_name: LONGEST_NAME }
    const amount = usd('123456.123456789')
    const titles = settlementChoices(
      [
        settlement({ from: long, amount }),
        settlement({ id: 'st_out', from: me, to: long, amount }),
      ],
      ME,
      new Map()
    ).map((choice) => choice.title)

    expect(titles).toEqual([
      `$123,456.123456789 from ${LONGEST_NAME}`,
      `$123,456.123456789 to ${LONGEST_NAME}`,
    ])
    for (const title of titles) {
      expect(columnsThrough(title, '$123,456.123456789')).toBeLessThanOrEqual(
        60
      )
    }
  })
})

describe('/splitwise', () => {
  test('Balances shows the summary in an alert', async () => {
    const { ctx, shown, toasts } = fakeContext(['Balances'])
    const { fetchImpl } = server()

    await runCommand(ctx, ENV, fetchImpl, splitwise)

    expect(shown[0]?.options?.map((option) => option.title)).toEqual([
      'Balances',
      'Expenses',
      'Activity',
      'Settle up',
      'Settlements',
      'Settings',
    ])
    expect(shown[1]).toEqual({
      kind: 'alert',
      title: 'Balances',
      message: balanceMessage(summary),
    })
    expect(toasts).toEqual([])
  })

  test('Expenses lists recent usage and says when only the first page is shown', async () => {
    const { ctx, shown } = fakeContext(['Expenses', undefined])
    const { fetchImpl, requests } = server({
      usage: [usage()],
      nextCursor: 'c2',
    })

    await runCommand(ctx, ENV, fetchImpl, splitwise)

    const list = requests.find((request) => request.url.includes('/api/usage'))!
    expect(new URL(list.url).searchParams.get('limit')).toBe(String(LIST_LIMIT))
    expect(shown[1]?.title).toBe(
      'Recent expenses (first 1; the dashboard has the rest)'
    )
    expect(shown[1]?.options?.map((option) => option.title)).toEqual([
      'claude-sonnet-4-5 · $0.004125',
    ])
  })

  test('shows a usage outcome from the server as plain text', async () => {
    const { ctx, shown } = fakeContext([
      'Expenses',
      'claude-sonnet-4-5 · $0.004125',
    ])
    const outcome = HOSTILE as UsageEvent['outcome']
    const { fetchImpl } = server({ usage: [usage({ outcome })] })

    await runCommand(ctx, ENV, fetchImpl, splitwise)

    expectNeutralised(shown[2]?.message)
  })

  test('picking an expense shows all of its details', async () => {
    const { ctx, shown } = fakeContext([
      'Expenses',
      'claude-sonnet-4-5 · $0.004125',
    ])
    const { fetchImpl } = server({ usage: [usage()] })

    await runCommand(ctx, ENV, fetchImpl, splitwise)

    expect(shown[2]).toEqual({
      kind: 'alert',
      title: 'Expense',
      message: [
        'claude-sonnet-4-5 · $0.004125',
        '2026-12-03 09:30 UTC',
        'borrowed from Bob',
        'priced from anthropic.com/pricing 2026-11-01',
        'input 1,200, output 300, cache read 4,000, reasoning 50',
      ].join('\n'),
    })
  })

  test.each([null, HOSTILE])(
    'lists and opens an expense whose tokens are %p as token counts missing',
    async (tokens) => {
      const { ctx, shown, toasts } = fakeContext([
        'Expenses',
        'claude-sonnet-4-5 · $0.004125',
      ])
      const { fetchImpl } = server({
        usage: [usage({ tokens: tokens as unknown as UsageEvent['tokens'] })],
      })

      await runCommand(ctx, ENV, fetchImpl, splitwise)

      expect(toasts).toEqual([])
      expect(shown[2]?.message).toEndWith('\ntoken counts missing')
    }
  )

  test('Settle up posts the exact decimal amount with an Idempotency-Key after confirmation', async () => {
    const { ctx, shown, toasts } = fakeContext([
      'Settle up',
      'Carol',
      ' $0.004125 ',
      true,
    ])
    const { fetchImpl, requests } = server({
      onPost: () =>
        Response.json(
          settlement({ from: me, to: carol, amount: usd('0.004125') }),
          { status: 201 }
        ),
    })

    await runCommand(ctx, ENV, fetchImpl, splitwise)

    expect(shown.find((dialog) => dialog.kind === 'confirm')?.message).toBe(
      'Record that you paid Carol $0.004125? Balances change only after Carol confirms.'
    )
    const [post] = posts(requests)
    expect(new URL(post!.url).pathname).toBe('/api/settlements')
    expect(post!.headers.get('Idempotency-Key')).toMatch(/^[0-9a-f-]{36}$/)
    expect(await post!.json()).toEqual({
      to_user_id: carol.id,
      amount: usd('0.004125'),
    })
    expect(toasts).toEqual([
      {
        title: 'Payment recorded',
        message:
          'Recorded $0.004125 paid to Carol. Balances change once Carol confirms.',
        variant: 'success',
      },
    ])
  })

  test('each settlement gets a fresh Idempotency-Key', async () => {
    const { fetchImpl, requests } = server()
    for (let run = 0; run < 2; run++) {
      const { ctx } = fakeContext(['Settle up', 'Carol', '1', true])
      await runCommand(ctx, ENV, fetchImpl, splitwise)
    }

    const keys = posts(requests).map((request) =>
      request.headers.get('Idempotency-Key')
    )
    expect(keys).toHaveLength(2)
    expect(keys[0]).not.toBe(keys[1])
  })

  test('Settle up refused because the former friend is already settled says so', async () => {
    const { ctx, toasts } = fakeContext(['Settle up', 'Carol', '1', true])
    const { fetchImpl } = server({
      onPost: () =>
        Response.json(
          { error: { code: 'not_found', message: 'not found' } },
          { status: 404 }
        ),
    })

    await runCommand(ctx, ENV, fetchImpl, splitwise)

    expect(toasts.map((toast) => toast.message)).toEqual([
      "You can't pay Carol anymore: you're not friends and your balance with them is settled.",
    ])
  })

  test('declining the confirmation sends nothing', async () => {
    const { ctx, toasts } = fakeContext(['Settle up', 'Carol', '1', false])
    const { fetchImpl, requests } = server()

    await runCommand(ctx, ENV, fetchImpl, splitwise)

    expect(posts(requests)).toEqual([])
    expect(toasts).toEqual([])
  })

  test.each([
    '',
    '0',
    '-3',
    '1e3',
    '0.1234567891',
    'abc',
    '1,000',
    '1000000000',
  ])('Settle up rejects %p before sending anything', async (typed) => {
    const { ctx, toasts } = fakeContext(['Settle up', 'Carol', typed])
    const { fetchImpl, requests } = server()

    await runCommand(ctx, ENV, fetchImpl, splitwise)

    expect(posts(requests)).toEqual([])
    expect(toasts.map((toast) => toast.message)).toEqual([
      'Enter an amount above $0 such as 5 or 12.50, with at most 9 decimal places.',
    ])
  })

  test('Settle up lists the friends and groups you owe', async () => {
    const { ctx, shown } = fakeContext(['Settle up', undefined])
    const { fetchImpl } = server()

    await runCommand(ctx, ENV, fetchImpl, splitwise)

    expect(
      shown[1]?.options?.map(({ title, description }) => ({
        title,
        description,
      }))
    ).toEqual([
      { title: 'Carol', description: 'you owe $0.004125' },
      { title: 'Alpha team', description: 'group · you owe $2.245875001' },
    ])
  })

  test('Settle up in a group pays the chosen member with the group_id', async () => {
    const { ctx, shown, toasts } = fakeContext([
      'Settle up',
      'Alpha team',
      'Bob',
      '2',
      true,
    ])
    const { fetchImpl, requests } = server({
      onPost: () =>
        Response.json(
          settlement({
            from: me,
            to: bob,
            group_id: alpha.id,
            amount: usd('2'),
          }),
          { status: 201 }
        ),
    })

    await runCommand(ctx, ENV, fetchImpl, splitwise)

    expect(shown[2]?.title).toBe('Pay whom in Alpha team?')
    expect(shown[2]?.options?.map((option) => option.title)).toEqual(['Bob'])
    expect(shown[3]).toEqual({
      kind: 'prompt',
      title: 'Pay Bob in Alpha team',
      description:
        'You owe $2.245875001 in Alpha team. Enter the amount you paid Bob.',
    })
    expect(shown[4]?.message).toBe(
      'Record that you paid Bob $2.00 in Alpha team? Balances change only after Bob confirms.'
    )
    const [post] = posts(requests)
    expect(new URL(post!.url).pathname).toBe('/api/settlements')
    expect(post!.headers.get('Idempotency-Key')).toMatch(/^[0-9a-f-]{36}$/)
    expect(await post!.json()).toEqual({
      to_user_id: bob.id,
      group_id: alpha.id,
      amount: usd('2'),
    })
    expect(toasts).toEqual([
      {
        title: 'Payment recorded',
        message:
          'Recorded $2.00 paid to Bob in Alpha team. Balances change once Bob confirms.',
        variant: 'success',
      },
    ])
  })

  test('Settle up in a group offers members from later pages', async () => {
    const { ctx, shown } = fakeContext(['Settle up', 'Alpha team', undefined])
    const { fetchImpl } = server({ members: [me, bob], paged: true })

    await runCommand(ctx, ENV, fetchImpl, splitwise)

    expect(shown[2]?.title).toBe('Pay whom in Alpha team?')
    expect(shown[2]?.options?.map((option) => option.title)).toEqual(['Bob'])
  })

  test('a group with no one else to pay says so and sends nothing', async () => {
    const { ctx, toasts } = fakeContext(['Settle up', 'Alpha team'])
    const { fetchImpl, requests } = server({ members: [me] })

    await runCommand(ctx, ENV, fetchImpl, splitwise)

    expect(posts(requests)).toEqual([])
    expect(toasts.map((toast) => toast.message)).toEqual([
      'No one else is in this group.',
    ])
  })

  test('a group payment refused as out of scope says so', async () => {
    const { ctx, toasts } = fakeContext([
      'Settle up',
      'Alpha team',
      'Bob',
      '1',
      true,
    ])
    const { fetchImpl } = server({
      onPost: () =>
        Response.json(
          { error: { code: 'not_found', message: 'not found' } },
          { status: 404 }
        ),
    })

    await runCommand(ctx, ENV, fetchImpl, splitwise)

    expect(toasts.map((toast) => toast.message)).toEqual([
      "You can't pay Bob in Alpha team anymore: they're not in it and your balance with them there is settled.",
    ])
  })

  test('Settle up with nothing owed says so', async () => {
    const { ctx, shown, toasts } = fakeContext(['Settle up'])
    const owed = {
      ...summary,
      entries: summary.entries.filter(
        (entry) => !entry.net.amount.startsWith('-')
      ),
    }
    const { fetchImpl } = server({ balances: owed })

    await runCommand(ctx, ENV, fetchImpl, splitwise)

    expect(shown).toHaveLength(1)
    expect(toasts[0]?.message).toBe('You do not owe any friend or group.')
  })

  test.each([
    ['Confirm', [], 'confirm', 'Confirmed: Bob paid you $1.25.'],
    ['Reject', [true], 'reject', "Rejected Bob's payment of $1.25."],
  ])(
    'Settlements: %s a payment addressed to me',
    async (answer, confirm, decision, message) => {
      const { ctx, toasts } = fakeContext([
        'Settlements',
        '$1.25 from Bob',
        answer,
        ...confirm,
      ])
      const { fetchImpl, requests } = server({ settlements: [settlement()] })

      await runCommand(ctx, ENV, fetchImpl, splitwise)

      expect(
        posts(requests).map((request) => new URL(request.url).pathname)
      ).toEqual([`/api/settlements/st_1/${decision}`])
      expect(toasts).toEqual([
        { title: 'Settlements', message, variant: 'success' },
      ])
    }
  )

  test.each([
    ['Confirm', [], 'confirm'],
    ['Reject', [true], 'reject'],
  ])(
    'Settlements: %s a group payment addressed to me',
    async (answer, confirm, decision) => {
      const { ctx, shown } = fakeContext([
        'Settlements',
        '$1.25 from Bob',
        answer,
        ...confirm,
      ])
      const { fetchImpl, requests } = server({
        settlements: [settlement({ id: 'st_g', group_id: alpha.id })],
      })

      await runCommand(ctx, ENV, fetchImpl, splitwise)

      expect(shown[1]?.options?.[0]?.description).toBe(
        'confirm or reject · Group: Alpha team'
      )
      expect(
        posts(requests).map((request) => new URL(request.url).pathname)
      ).toEqual([`/api/settlements/st_g/${decision}`])
    }
  )

  test('Reject asks first, as a danger confirm', async () => {
    const { ctx, shown } = fakeContext([
      'Settlements',
      '$1.25 from Bob',
      'Reject',
      true,
    ])
    const { fetchImpl } = server({ settlements: [settlement()] })

    await runCommand(ctx, ENV, fetchImpl, splitwise)

    expect(shown.at(-1)).toEqual({
      kind: 'confirm',
      title: "Reject Bob's payment of $1.25?",
      message:
        'Balances stay as they are and Bob is notified. This cannot be undone.',
      danger: true,
    })
  })

  test.each([false, undefined])(
    'a Reject not confirmed (%p) sends nothing',
    async (confirmed) => {
      const { ctx, toasts } = fakeContext([
        'Settlements',
        '$1.25 from Bob',
        'Reject',
        confirmed,
      ])
      const { fetchImpl, requests } = server({ settlements: [settlement()] })

      await runCommand(ctx, ENV, fetchImpl, splitwise)

      expect(posts(requests)).toHaveLength(0)
      expect(toasts).toEqual([])
    }
  )

  test('shows a settlement status from the server as plain text', async () => {
    const { ctx, shown } = fakeContext(['Settlements', undefined])
    const status = HOSTILE as Settlement['status']
    const { fetchImpl } = server({ settlements: [settlement({ status })] })

    await runCommand(ctx, ENV, fetchImpl, splitwise)

    expectNeutralised(shown[1]?.options?.[0]?.description)
  })

  test('Settlements names a group from a later page of groups', async () => {
    const { ctx, shown } = fakeContext(['Settlements', undefined])
    const { fetchImpl } = server({
      settlements: [settlement({ group_id: alpha.id })],
      groups: [{ ...alpha, id: 'g_0', name: 'Beta team' }, alpha],
      paged: true,
    })

    await runCommand(ctx, ENV, fetchImpl, splitwise)

    expect(shown[1]?.options?.[0]?.description).toBe(
      'confirm or reject · Group: Alpha team'
    )
  })

  test('Settlements offers a payment awaiting me from a later page first', async () => {
    const { ctx, shown, toasts } = fakeContext([
      'Settlements',
      '$1.25 from Bob',
      'Confirm',
    ])
    const { fetchImpl, requests } = server({
      settlements: [
        settlement({ id: 'st_0', from: me, to: bob }),
        settlement(),
      ],
      paged: true,
    })

    await runCommand(ctx, ENV, fetchImpl, splitwise)

    expect(shown[1]?.title).toBe('Settlements')
    expect(
      shown[1]?.options?.map(({ title, category }) => [title, category])
    ).toEqual([
      ['$1.25 from Bob', AWAITING_YOU],
      ['$1.25 to Bob', 'History'],
    ])
    expect(
      posts(requests).map((request) => new URL(request.url).pathname)
    ).toEqual(['/api/settlements/st_1/confirm'])
    expect(toasts.map((toast) => toast.message)).toEqual([
      'Confirmed: Bob paid you $1.25.',
    ])
  })

  test('Settlements keeps the status when the other name is long', async () => {
    const alexandra = {
      id: 'u_alexandra',
      handle: 'lender',
      display_name: 'Alexandra Northwood-Lindqvist',
    }
    const { ctx, shown } = fakeContext(['Settlements', undefined])
    const { fetchImpl } = server({
      settlements: [
        settlement({
          from: alexandra,
          amount: usd('0.02'),
          note: 'lunch money',
          created_at: '2026-12-03T20:59:00Z',
        }),
        settlement({
          id: 'st_out',
          from: me,
          to: alexandra,
          amount: usd('0.01'),
          note: 'Paying back the borrowed northwood reasoning tokens',
          created_at: '2026-12-03T20:59:00Z',
        }),
      ],
    })

    await runCommand(ctx, ENV, fetchImpl, splitwise)

    expect(shown[1]?.options?.map((option) => option.description)).toEqual([
      'confirm or reject · lunch money',
      'awaiting confirmation',
    ])
  })

  test('Settlements: picking history or my own pending payment sends nothing', async () => {
    const outgoing = settlement({ id: 'st_out', from: me, to: carol })
    const { ctx } = fakeContext(['Settlements', '$1.25 to Carol'])
    const { fetchImpl, requests } = server({ settlements: [outgoing] })

    await runCommand(ctx, ENV, fetchImpl, splitwise)

    expect(posts(requests)).toEqual([])
  })

  test.each([
    [
      400,
      {
        error: {
          code: 'validation_failed',
          message: `amount\u001b[31m ${'!'.repeat(500)}`,
        },
      },
      /^The server rejected the request: amount \[31m !+…$/,
    ],
    [
      403,
      { error: { code: 'forbidden', message: 'internal detail' } },
      /^That item does not exist or is not visible to you\.$/,
    ],
    [
      409,
      {
        error: {
          code: 'conflict',
          message: 'You already confirmed this payment.',
        },
      },
      /^You already confirmed this payment\.$/,
    ],
  ])(
    'an HTTP %i envelope on confirm becomes one cleaned error toast',
    async (status, body, expected) => {
      const { ctx, toasts } = fakeContext([
        'Settlements',
        '$1.25 from Bob',
        'Confirm',
      ])
      const { fetchImpl } = server({
        settlements: [settlement()],
        onPost: () => Response.json(body, { status }),
      })

      await runCommand(ctx, ENV, fetchImpl, splitwise)

      expect(toasts).toHaveLength(1)
      expect(toasts[0]?.variant).toBe('error')
      expect(toasts[0]?.message).toMatch(expected)
      expect(toasts[0]?.message).not.toContain('\u001b')
    }
  )

  test('Activity lists notifications newest first, as the notifier words them', async () => {
    const items = [
      notice('n2', { title: `Payment${RLO} confirmed`, body: undefined }),
      notice('n1', { created_at: '2026-12-02T08:00:00Z' }),
    ]
    const { ctx, shown, toasts } = fakeContext(['Activity', undefined])
    const { fetchImpl } = server({
      notifications: () => ({ items, next_cursor: null }),
    })

    await runCommand(ctx, ENV, fetchImpl, splitwise)

    expect(shown[1]?.title).toBe('Activity')
    expect(
      shown[1]?.options?.map(({ title, description, footer }) => ({
        title,
        description,
        footer,
      }))
    ).toEqual([
      {
        title: 'Payment confirmed',
        description: undefined,
        footer: '2026-12-03 10:00 UTC',
      },
      {
        title: 'Payment to confirm',
        description: 'Bob says they paid you 1.25 USD. Confirm or reject it.',
        footer: '2026-12-02 08:00 UTC',
      },
    ])
    expect(activityChoice(items[1]!)).toMatchObject({
      title: notificationText(items[1]!).title,
      description: notificationText(items[1]!).body,
    })
    expect(toasts).toEqual([])
  })

  test('picking an Activity entry shows all of it', async () => {
    const { ctx, shown } = fakeContext(['Activity', 'Payment to confirm'])
    const { fetchImpl } = server({
      notifications: () => ({ items: [notice('n1')], next_cursor: null }),
    })

    await runCommand(ctx, ENV, fetchImpl, splitwise)

    expect(shown[2]).toEqual({
      kind: 'alert',
      title: 'Activity',
      message: [
        'Payment to confirm',
        '2026-12-03 10:00 UTC',
        'Bob says they paid you 1.25 USD. Confirm or reject it.',
      ].join('\n'),
    })
  })

  test('Activity follows next_cursor and stops after a bounded number of pages', async () => {
    const { ctx, shown } = fakeContext(['Activity', undefined])
    const { fetchImpl, requests } = server({
      notifications: (cursor) => {
        const page = Number(cursor ?? '0')
        return { items: [notice(`n${page}`)], next_cursor: String(page + 1) }
      },
    })

    await runCommand(ctx, ENV, fetchImpl, splitwise)

    const lists = requests
      .filter((request) => request.url.includes('/api/notifications'))
      .map((request) => new URL(request.url).searchParams)
    expect(lists.map((query) => query.get('cursor'))).toEqual([
      null,
      ...Array.from({ length: ACTIVITY_PAGES - 1 }, (_, i) => String(i + 1)),
    ])
    expect(
      lists.every((query) => query.get('limit') === String(LIST_LIMIT))
    ).toBe(true)
    expect(lists.every((query) => query.get('unread') === null)).toBe(true)
    expect(shown[1]?.title).toBe(
      `Activity (latest ${ACTIVITY_PAGES}; the dashboard has the rest)`
    )
    expect(shown[1]?.options).toHaveLength(ACTIVITY_PAGES)
  })

  test('Activity with no notifications says so', async () => {
    const { ctx, shown, toasts } = fakeContext(['Activity'])
    const { fetchImpl } = server()

    await runCommand(ctx, ENV, fetchImpl, splitwise)

    expect(shown).toHaveLength(1)
    expect(toasts).toEqual([
      { title: 'Activity', message: 'No notifications yet.', variant: 'info' },
    ])
  })

  test('Activity never marks anything read', async () => {
    const unread = [notice('n2'), notice('n1')]
    const { fetchImpl, requests } = server({
      notifications: (cursor) =>
        cursor === null
          ? { items: unread.slice(0, 1), next_cursor: 'c2' }
          : { items: unread.slice(1), next_cursor: null },
    })
    for (const answer of [undefined, 'Payment to confirm']) {
      const { ctx } = fakeContext(['Activity', answer])
      await runCommand(ctx, ENV, fetchImpl, splitwise)
    }

    expect(requests.length).toBeGreaterThan(0)
    expect(requests.map((request) => request.method)).not.toContain('POST')
    expect(
      requests.filter((request) =>
        new URL(request.url).pathname.startsWith('/api/notifications/read')
      )
    ).toEqual([])
  })
})
