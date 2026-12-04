import { describedText } from '@/test/aria'
import { type Handler, serveRoutes } from '@/test/fetch-mock'
import { page } from '@/test/page'
import { renderPage } from '@/test/render'
import { cell, wraps, wrapsText } from '@/test/wrap'
import { fireEvent, screen, waitFor, within } from '@testing-library/react'
import type { components } from '@token-splitwise/sdk'
import { describe, expect, test } from 'bun:test'
import { Splitwise } from './index'

type Schemas = components['schemas']

const ME = { id: 'u_me', handle: 'me', display_name: 'Me' }
const ANA = { id: 'u_ana', handle: 'ana', display_name: 'Ana' }
const usd = (amount: string) => ({ amount, currency: 'USD' as const })

const BALANCES: Schemas['BalanceSummary'] = {
  total: usd('-9.5'),
  you_owe: usd('12.5'),
  you_are_owed: usd('3'),
  entries: [
    {
      counterparty: { type: 'user', id: ANA.id, display_name: 'Ana' },
      net: usd('-12.5'),
    },
    {
      counterparty: { type: 'user', id: 'u_bob', display_name: 'Bob' },
      net: usd('3'),
    },
    {
      counterparty: { type: 'group', id: 'g_1', display_name: 'Lab' },
      net: usd('0'),
    },
    {
      counterparty: { type: 'user', id: 'u_cy', display_name: 'Cy' },
      net: usd('-1234567890.5'),
    },
  ],
  unresolved_count: 2,
}

const EXPENSE: Schemas['Expense'] = {
  id: 'e_1',
  kind: 'usage',
  occurred_at: '2026-11-30T10:00:00Z',
  debtor: ME,
  creditor: ANA,
  amount: usd('12.5'),
}

const TO_ME: Schemas['Settlement'] = {
  id: 's_in',
  from: ANA,
  to: ME,
  amount: usd('7.25'),
  status: 'pending',
  created_at: '2026-11-30T11:00:00Z',
}

const FROM_ME: Schemas['Settlement'] = {
  ...TO_ME,
  id: 's_out',
  from: ME,
  to: ANA,
  amount: usd('5'),
}

const apiError = (status: number, message: string, fields?: object) =>
  Response.json(
    { error: { code: `http_${status}`, message, fields } },
    { status }
  )

function serve(overrides: Record<string, Handler> = {}) {
  const routes: Record<string, Handler> = {
    'GET /api/me': () =>
      Response.json({ ...ME, created_at: EXPENSE.occurred_at }),
    'GET /api/balances': () => Response.json(BALANCES),
    'GET /api/expenses': () => Response.json(page([EXPENSE])),
    'GET /api/usage': () => Response.json(page([])),
    'GET /api/settlements': () => Response.json(page([TO_ME, FROM_ME])),
    'GET /api/friends': () =>
      Response.json(
        page([{ user: ANA, since: EXPENSE.occurred_at, net: usd('-12.5') }])
      ),
    'GET /api/groups': () => Response.json(page([])),
    ...overrides,
  }
  serveRoutes(routes)
}

function renderSplitwise() {
  return renderPage(<Splitwise />)
}

const figure = (label: HTMLElement) => label.parentElement?.textContent

const openTab = (name: string) =>
  fireEvent.mouseDown(screen.getByRole('tab', { name }), { button: 0 })

describe('Splitwise balances', () => {
  test('shows a loading state, then totals and the unresolved count', async () => {
    let release = () => {}
    const gate = new Promise<void>((resolve) => (release = resolve))
    serve({
      'GET /api/balances': async () => {
        await gate
        return Response.json(BALANCES)
      },
    })
    renderSplitwise()

    screen.getByText('Loading balances…')
    release()

    const total = await screen.findByText('Total balance')
    expect(figure(total)).toContain('-$9.50')
    expect(figure(screen.getByText('You are owed'))).toContain('$3.00')
    screen.getByText(
      "2 usage events couldn't be priced, so these balances leave them out."
    )
  })

  test('says one unpriced event is left out of the balances', async () => {
    serve({
      'GET /api/balances': () =>
        Response.json({ ...BALANCES, unresolved_count: 1 }),
    })
    renderSplitwise()
    await screen.findByText(
      "1 usage event couldn't be priced, so these balances leave it out."
    )
  })

  test('labels each counterparty balance in words as well as sign', async () => {
    serve()
    renderSplitwise()

    const row = async (name: string) =>
      (await screen.findByText(name, { selector: 'li span' })).closest('li')!
    const ana = await row('Ana')
    expect(ana.textContent).toContain('You owe')
    expect(ana.textContent).toContain('-$12.50')
    const bob = await row('Bob')
    expect(bob.textContent).toContain('Owes you')
    expect(bob.textContent).toContain('+$3.00')
    const lab = await row('Lab')
    expect(lab.textContent).toContain('Settled up')
    expect(lab.textContent).toContain('$0.00')
    const cy = await row('Cy')
    expect(cy.textContent).toContain('You owe')

    within(ana).getByRole('button', { name: 'Settle up with Ana' })
    expect(within(bob).queryByRole('button') === null).toBe(true)
  })

  test('labels a user who is no longer a friend as a former friend', async () => {
    serve()
    renderSplitwise()

    const label = async (name: string) =>
      (await screen.findByText(name, { selector: 'li span' }))
        .closest('li')!
        .querySelector('span.text-xs')?.textContent
    await waitFor(async () =>
      expect(await label('Cy')).toBe('Former friend · You owe')
    )
    expect(await label('Ana')).toBe('Friend · You owe')
  })

  test('keeps "Friend" while the friend list is unavailable', async () => {
    serve({ 'GET /api/friends': () => apiError(500, 'Down.') })
    const { queryClient } = renderSplitwise()

    const cy = (await screen.findByText('Cy', { selector: 'li span' })).closest(
      'li'
    )!
    expect(cy.querySelector('span.text-xs')?.textContent).toBe(
      'Friend · You owe'
    )
    await waitFor(() =>
      expect(queryClient.getQueryState(['friends', 'options'])?.status).toBe(
        'error'
      )
    )
    expect(cy.querySelector('span.text-xs')?.textContent).toBe(
      'Friend · You owe'
    )
  })

  test('splits balances into Friends and Groups, totals unchanged', async () => {
    serve()
    renderSplitwise()

    const names = (region: HTMLElement) =>
      [...region.querySelectorAll('li span.font-medium')].map(
        (span) => span.textContent
      )
    const friends = await screen.findByRole('region', { name: 'Friends' })
    await within(friends).findByText('Ana')
    expect(names(friends)).toEqual(['Ana', 'Bob', 'Cy'])
    const groups = screen.getByRole('region', { name: 'Groups' })
    expect(names(groups)).toEqual(['Lab'])
    within(friends).getByRole('list', { name: 'Balances with friends' })
    within(groups).getByRole('list', { name: 'Balances with groups' })
    expect(figure(screen.getByText('Total balance'))).toContain('-$9.50')
  })

  test('says when one side has no balances', async () => {
    serve({
      'GET /api/balances': () =>
        Response.json({
          ...BALANCES,
          entries: BALANCES.entries.filter(
            ({ counterparty }) => counterparty.type === 'group'
          ),
        }),
    })
    renderSplitwise()

    const friends = await screen.findByRole('region', { name: 'Friends' })
    within(friends).getByText('No balances with friends.')
    within(screen.getByRole('region', { name: 'Groups' })).getByText('Lab')
  })

  test('says you are settled up when there are no balances', async () => {
    serve({
      'GET /api/balances': () =>
        Response.json({ ...BALANCES, entries: [], unresolved_count: 0 }),
    })
    renderSplitwise()
    await screen.findByText('You are all settled up')
    screen.getByRole('button', { name: 'Record a payment' })
  })

  test('shows the error and retries on request', async () => {
    let calls = 0
    serve({
      'GET /api/balances': () =>
        ++calls === 1
          ? apiError(500, 'Server unavailable.')
          : Response.json(BALANCES),
    })
    renderSplitwise()

    const alert = (
      await screen.findByText("Couldn't load your balances.")
    ).closest('[role=alert]') as HTMLElement
    expect(alert.textContent).toContain(
      'The server hit a problem. Try again in a moment.'
    )
    fireEvent.click(within(alert).getByRole('button', { name: 'Try again' }))
    await screen.findByText('Total balance')
  })
})

describe('Splitwise expenses', () => {
  test('lists expenses from your point of view', async () => {
    const BOB = { id: 'u_bob', handle: 'bob', display_name: 'Bob' }
    serve({
      'GET /api/expenses': () =>
        Response.json(
          page([
            EXPENSE,
            {
              ...EXPENSE,
              id: 'e_2',
              debtor: BOB,
              creditor: ME,
              amount: usd('3'),
            },
            {
              ...EXPENSE,
              id: 'e_3',
              kind: 'settlement',
              debtor: ME,
              creditor: ANA,
              amount: usd('2'),
            },
          ])
        ),
    })
    renderSplitwise()
    const table = await screen.findByRole('table', { name: 'Expenses' })
    const row = (text: string) =>
      within(table).getByText(text).closest('tr')!.textContent

    expect(row('You owe Ana')).toContain('-$12.50')
    expect(row('You owe Ana')).toContain('Usage')
    expect(row('Bob owes you')).toContain('+$3.00')
    expect(row('Ana paid you')).toContain('-$2.00')
    expect(row('Ana paid you')).toContain('Settlement')
  })

  test('filters by counterparty on the server', async () => {
    const searches: string[] = []
    serve({
      'GET /api/expenses': (request) => {
        searches.push(new URL(request.url).search)
        return Response.json(page([EXPENSE]))
      },
    })
    renderSplitwise()
    await screen.findByRole('option', { name: 'With Ana' })

    fireEvent.change(screen.getByLabelText('Show'), {
      target: { value: 'user:u_ana' },
    })

    await waitFor(() => expect(searches.at(-1)).toBe('?counterparty_id=u_ana'))
    expect(searches[0]).toBe('')
  })

  test('shows the empty state', async () => {
    serve({ 'GET /api/expenses': () => Response.json(page([])) })
    renderSplitwise()
    await screen.findByText('No expenses yet')
  })

  test('shows the error and retries on request', async () => {
    let calls = 0
    serve({
      'GET /api/expenses': () =>
        ++calls === 1
          ? apiError(500, 'Server unavailable.')
          : Response.json(page([EXPENSE])),
    })
    renderSplitwise()
    const alert = (await screen.findByText("Couldn't load expenses.")).closest(
      '[role=alert]'
    ) as HTMLElement
    fireEvent.click(within(alert).getByRole('button', { name: 'Try again' }))
    await screen.findByText('You owe Ana')
  })
})

describe('Splitwise activity', () => {
  const unresolved: Schemas['UsageEvent'] = {
    id: 'ue_1',
    occurred_at: '2026-11-30T10:00:00Z',
    provider_id: 'p_1',
    model: 'gpt-5',
    borrower: ME,
    lender: ANA,
    resolution: 'unresolved_pricing',
    own_resource: false,
    subscription_equivalent: false,
    tokens: {
      input: 1200,
      output: 300,
      cache_read: 0,
      cache_write: 0,
      reasoning: 40,
    },
  }

  test('shows unresolved usage as Unresolved, never as $0', async () => {
    serve({ 'GET /api/usage': () => Response.json(page([unresolved])) })
    renderSplitwise()
    openTab('Activity')

    const table = await screen.findByRole('table', { name: 'Usage activity' })
    within(table).getByText('Unresolved')
    within(table).getByText('No official price')
    expect(table.textContent).not.toContain('$0')
  })

  const large: Schemas['UsageEvent'] = {
    ...unresolved,
    tokens: {
      input: 2_612_345,
      output: 812_400,
      cache_read: 0,
      cache_write: 0,
      reasoning: 999,
      other: { image: 12 },
    },
  }

  const tokenDetails = (table: HTMLElement) =>
    within(table).getByRole('button', {
      name: 'Token details for gpt-5, You used Ana’s provider',
    })

  const compactTokens = (table: HTMLElement) =>
    [...tokenDetails(table).querySelectorAll(':scope > :not(.sr-only)')].map(
      (span) => span.textContent
    )

  test('shows large token counts compactly, exact in the description', async () => {
    serve({ 'GET /api/usage': () => Response.json(page([large])) })
    renderSplitwise()
    openTab('Activity')

    const table = await screen.findByRole('table', { name: 'Usage activity' })
    expect(compactTokens(table)).toEqual([
      'In2.6M',
      'Out812.4K',
      'Reasoning999',
      'image12',
    ])
    expect(describedText(tokenDetails(table))).toBe(
      'Input 2,612,345; Output 812,400; Reasoning 999; image 12'
    )
  })

  test('lists input and output tokens, and other categories only when billed', async () => {
    serve({ 'GET /api/usage': () => Response.json(page([unresolved])) })
    renderSplitwise()
    openTab('Activity')

    const table = await screen.findByRole('table', { name: 'Usage activity' })
    expect(compactTokens(table)).toEqual(['In1.2K', 'Out300', 'Reasoning40'])
  })

  test('opens every exact token count from a focusable button; Escape returns focus', async () => {
    serve({ 'GET /api/usage': () => Response.json(page([large])) })
    renderSplitwise()
    openTab('Activity')

    const table = await screen.findByRole('table', { name: 'Usage activity' })
    const trigger = tokenDetails(table)
    expect(trigger.tagName).toBe('BUTTON')
    trigger.focus()
    expect(document.activeElement === trigger).toBe(true)
    // happy-dom does not turn Enter into a click; a native button does.
    fireEvent.click(trigger)

    const details = await screen.findByRole('dialog', { name: 'Token details' })
    const counts = [...details.querySelectorAll('dt')].map((dt) => [
      dt.textContent,
      dt.nextElementSibling?.textContent,
    ])
    expect(counts).toEqual([
      ['Input', '2,612,345'],
      ['Output', '812,400'],
      ['Cache read', '0'],
      ['Cache write', '0'],
      ['Reasoning', '999'],
      ['image', '12'],
    ])

    fireEvent.keyDown(details, { key: 'Escape' })
    await waitFor(() =>
      expect(
        screen.queryByRole('dialog', { name: 'Token details' }) === null
      ).toBe(true)
    )
    expect(document.activeElement === trigger).toBe(true)
  })

  test('says "your provider" when you are the lender', async () => {
    serve({
      'GET /api/usage': () =>
        Response.json(
          page([
            unresolved,
            { ...unresolved, id: 'ue_2', borrower: ANA, lender: ME },
          ])
        ),
    })
    renderSplitwise()
    openTab('Activity')

    const table = await screen.findByRole('table', { name: 'Usage activity' })
    within(table).getByText('You used Ana’s provider')
    within(table).getByText('Ana used your provider')
    expect(table.textContent).not.toContain('You’s')
  })

  test('asks the server for one role at a time', async () => {
    const searches: string[] = []
    serve({
      'GET /api/usage': (request) => {
        searches.push(new URL(request.url).search)
        return Response.json(page([]))
      },
    })
    renderSplitwise()
    openTab('Activity')
    await screen.findByText('No activity yet')

    const panel = screen.getByRole('tabpanel')
    fireEvent.change(within(panel).getByLabelText('Show'), {
      target: { value: 'lender' },
    })

    await waitFor(() => expect(searches.at(-1)).toBe('?role=lender'))
    expect(searches[0]).toBe('?role=any')
  })
})

describe('Splitwise settlements', () => {
  test('lets only the recipient decide', async () => {
    serve()
    renderSplitwise()
    openTab('Settlements')

    const outgoing = (await screen.findByText('Waiting for Ana')).closest('tr')!
    expect(within(outgoing).queryByRole('button') === null).toBe(true)
    const incoming = screen.getByText('Ana paid you').closest('tr')!
    within(incoming).getByRole('button', { name: 'Confirm' })
    within(incoming).getByRole('button', { name: 'Reject' })
  })

  test.each([
    ['Confirm', 'Confirm payment', 'confirm', "Confirmed Ana's $7.25 payment."],
    ['Reject', 'Reject payment', 'reject', "Rejected Ana's $7.25 payment."],
  ])(
    '%s posts the decision, refreshes balances and toasts',
    async (button, action, decision, message) => {
      const posted: string[] = []
      let balanceFetches = 0
      serve({
        'GET /api/balances': () => {
          balanceFetches += 1
          return Response.json(BALANCES)
        },
        [`POST /api/settlements/s_in/${decision}`]: (request) => {
          posted.push(`${request.method} ${new URL(request.url).pathname}`)
          return Response.json({ ...TO_ME, status: 'confirmed' })
        },
      })
      renderSplitwise()
      openTab('Settlements')

      const incoming = (await screen.findByText('Ana paid you')).closest('tr')!
      fireEvent.click(within(incoming).getByRole('button', { name: button }))
      const dialog = await screen.findByRole('alertdialog')
      expect(dialog.textContent).toContain('Ana')
      expect(dialog.textContent).toContain('$7.25')
      const fetchesBefore = balanceFetches
      fireEvent.click(within(dialog).getByRole('button', { name: action }))

      await screen.findByText(message)
      await waitFor(() =>
        expect(screen.queryByRole('alertdialog') === null).toBe(true)
      )
      expect(posted).toEqual([`POST /api/settlements/s_in/${decision}`])
      await waitFor(() => expect(balanceFetches).toBeGreaterThan(fetchesBefore))
    }
  )

  test('confirming marks the cached friend balances stale', async () => {
    serve({
      'POST /api/settlements/s_in/confirm': () =>
        Response.json({ ...TO_ME, status: 'confirmed' }),
    })
    const { queryClient } = renderSplitwise()
    queryClient.setQueryData(['friends', 'list'], { pages: [], pageParams: [] })
    openTab('Settlements')

    const incoming = (await screen.findByText('Ana paid you')).closest('tr')!
    fireEvent.click(within(incoming).getByRole('button', { name: 'Confirm' }))
    const dialog = await screen.findByRole('alertdialog')
    fireEvent.click(
      within(dialog).getByRole('button', { name: 'Confirm payment' })
    )

    await screen.findByText("Confirmed Ana's $7.25 payment.")
    expect(queryClient.getQueryState(['friends', 'list'])?.isInvalidated).toBe(
      true
    )
  })

  test('keeps the dialog open with the reason when the decision conflicts', async () => {
    serve({
      'POST /api/settlements/s_in/confirm': () =>
        apiError(409, 'You already confirmed this payment.'),
    })
    renderSplitwise()
    openTab('Settlements')

    const incoming = (await screen.findByText('Ana paid you')).closest('tr')!
    fireEvent.click(within(incoming).getByRole('button', { name: 'Confirm' }))
    const dialog = await screen.findByRole('alertdialog')
    fireEvent.click(
      within(dialog).getByRole('button', { name: 'Confirm payment' })
    )

    await within(dialog).findByText('You already confirmed this payment.')
  })

  test('shows the empty state with Settle up', async () => {
    serve({ 'GET /api/settlements': () => Response.json(page([])) })
    renderSplitwise()
    openTab('Settlements')
    await screen.findByText('No settlements yet')
    within(screen.getByRole('tabpanel')).getByRole('button', {
      name: 'Settle up',
    })
  })

  test('shows the error and retries on request', async () => {
    let calls = 0
    serve({
      'GET /api/settlements': () =>
        ++calls === 1
          ? apiError(500, 'Server unavailable.')
          : Response.json(page([TO_ME])),
    })
    renderSplitwise()
    openTab('Settlements')
    const alert = (
      await screen.findByText("Couldn't load settlements.")
    ).closest('[role=alert]') as HTMLElement
    fireEvent.click(within(alert).getByRole('button', { name: 'Try again' }))
    await screen.findByText('Ana paid you')
  })
})

const AMOUNT_FORMAT =
  'Enter an amount in US dollars, such as 12.50, with at most 9 digits on each side of the point.'

describe('Settle up', () => {
  async function openForm() {
    renderSplitwise()
    fireEvent.click(
      await screen.findByRole('button', { name: 'Settle up with Ana' })
    )
    const dialog = await screen.findByRole('dialog')
    await within(dialog).findByRole('option', { name: 'Ana (@ana)' })
    return dialog
  }

  const amountInput = (dialog: HTMLElement) =>
    within(dialog).getByLabelText('Amount (USD)') as HTMLInputElement

  function submit(dialog: HTMLElement, amount: string) {
    fireEvent.change(amountInput(dialog), { target: { value: amount } })
    fireEvent.click(
      within(dialog).getByRole('button', { name: 'Record payment' })
    )
  }

  test('links a failed group list to the Group field', async () => {
    serve({ 'GET /api/groups': () => apiError(500, 'Down.') })
    const dialog = await openForm()
    await within(dialog).findByText("Couldn't load your groups.")
    expect(
      describedText(within(dialog).getByLabelText('Group (optional)'))
    ).toContain("Couldn't load your groups.")
  })

  test('prefills the recipient and what you owe them', async () => {
    serve()
    const dialog = await openForm()
    expect(
      (within(dialog).getByLabelText('Paid to') as HTMLSelectElement).value
    ).toBe(ANA.id)
    expect(amountInput(dialog).value).toBe('12.5')
  })

  test.each([
    ['0', 'Amount must be greater than zero.'],
    ['-5', 'Amount must be greater than zero.'],
    ['12.5.0', AMOUNT_FORMAT],
    ['1234567890', AMOUNT_FORMAT],
    ['1.1234567891', AMOUNT_FORMAT],
    ['', 'Amount is required.'],
  ])('rejects %p before sending anything', async (amount, message) => {
    serve()
    const dialog = await openForm()
    submit(dialog, amount)
    await within(dialog).findByText(message)
  })

  test('posts the payment with one Idempotency-Key across retries', async () => {
    const posts: { key: string | null; body: unknown }[] = []
    serve({
      'POST /api/settlements': async (request) => {
        posts.push({
          key: request.headers.get('Idempotency-Key'),
          body: await request.json(),
        })
        return posts.length === 1
          ? apiError(503, 'Server unavailable.')
          : Response.json({ ...FROM_ME, amount: usd('12.5') }, { status: 201 })
      },
    })
    const dialog = await openForm()
    fireEvent.change(within(dialog).getByLabelText('Note (optional)'), {
      target: { value: '  dinner  ' },
    })
    submit(dialog, '12.50')
    await within(dialog).findByText(
      'The server is busy. Try again in a few seconds.'
    )

    fireEvent.click(
      within(dialog).getByRole('button', { name: 'Record payment' })
    )
    await screen.findByText(
      'Payment to Ana recorded. It counts once they confirm it.'
    )
    await waitFor(() =>
      expect(screen.queryByRole('dialog') === null).toBe(true)
    )

    expect(posts).toHaveLength(2)
    expect(posts[0]!.body).toEqual({
      to_user_id: 'u_ana',
      amount: { amount: '12.50', currency: 'USD' },
      note: 'dinner',
    })
    expect(posts[0]!.key?.length).toBeGreaterThanOrEqual(8)
    expect(posts[1]!.key).toBe(posts[0]!.key)
  })

  test('explains an idempotency conflict above the buttons', async () => {
    serve({
      'POST /api/settlements': () =>
        Response.json(
          { error: { code: 'idempotency_conflict', message: 'Key reused.' } },
          { status: 409 }
        ),
    })
    const dialog = await openForm()
    submit(dialog, '5')

    const alert = await within(dialog).findByRole('alert')
    expect(alert.textContent).toBe(
      'This request was already sent with different data. Close the dialog and try again.'
    )
  })

  test('shows server field errors on the matching field', async () => {
    serve({
      'POST /api/settlements': () =>
        apiError(400, 'Validation failed.', {
          amount: 'Amount exceeds the limit.',
        }),
    })
    const dialog = await openForm()
    submit(dialog, '5')

    await within(dialog).findByText('Amount exceeds the limit.')
    expect(amountInput(dialog).getAttribute('aria-invalid')).toBe('true')
  })
})

describe('Settle up scope', () => {
  const NIA = { id: 'u_nia', handle: 'nia', display_name: 'Nia' }
  const OLA = { id: 'u_ola', handle: 'ola', display_name: 'Ola' }
  const LAB = {
    id: 'g_1',
    name: 'Lab',
    member_count: 3,
    my_role: 'member',
    created_at: '2026-10-01T00:00:00Z',
  }
  const member = (user: typeof ME, role = 'member') => ({
    user,
    role,
    joined_at: '2026-10-01T00:00:00Z',
  })

  function serveScope(overrides: Record<string, Handler> = {}) {
    serve({
      'GET /api/groups': () => Response.json(page([LAB])),
      'GET /api/groups/g_1/members': () =>
        Response.json(page([member(OLA, 'owner'), member(ME), member(NIA)])),
      ...overrides,
    })
  }

  const field = (dialog: HTMLElement, label: string) =>
    within(dialog).getByLabelText(label) as HTMLSelectElement
  const optionNames = (select: HTMLSelectElement) =>
    [...select.options].map((option) => option.textContent)

  function pay(dialog: HTMLElement, amount: string) {
    fireEvent.change(within(dialog).getByLabelText('Amount (USD)'), {
      target: { value: amount },
    })
    fireEvent.click(
      within(dialog).getByRole('button', { name: 'Record payment' })
    )
  }

  function recordPosts() {
    const posts: unknown[] = []
    const handler: Handler = async (request) => {
      posts.push(await request.json())
      return Response.json({ ...FROM_ME, to: NIA }, { status: 201 })
    }
    return { posts, handler }
  }

  test('a chosen group lists its members, minus me, as payees', async () => {
    const { posts, handler } = recordPosts()
    serveScope({ 'POST /api/settlements': handler })
    renderSplitwise()
    fireEvent.click(await screen.findByRole('button', { name: 'Settle up' }))
    const dialog = await screen.findByRole('dialog')
    await within(dialog).findByRole('option', { name: 'Lab' })

    fireEvent.change(field(dialog, 'Group (optional)'), {
      target: { value: 'g_1' },
    })
    await within(dialog).findByRole('option', { name: 'Nia (@nia)' })
    expect(optionNames(field(dialog, 'Paid to'))).toEqual([
      'Choose a member',
      'Ola (@ola)',
      'Nia (@nia)',
    ])

    fireEvent.change(field(dialog, 'Paid to'), { target: { value: 'u_nia' } })
    pay(dialog, '4')
    await waitFor(() => expect(posts).toHaveLength(1))
    expect(posts[0]).toEqual({
      to_user_id: 'u_nia',
      group_id: 'g_1',
      amount: { amount: '4', currency: 'USD' },
    })
  })

  test.each([
    ['a group with only me', 'g_1', 'No one else is in this group.'],
    ['no friends', '', 'Add a friend before recording a payment.'],
  ])(
    'with %s, Paid to stays reachable and takes the error',
    async (_, groupId, emptyText) => {
      const { posts, handler } = recordPosts()
      serveScope({
        'GET /api/friends': () => Response.json(page([])),
        'GET /api/groups/g_1/members': () =>
          Response.json(page([member(ME, 'owner')])),
        'POST /api/settlements': handler,
      })
      renderSplitwise()
      fireEvent.click(await screen.findByRole('button', { name: 'Settle up' }))
      const dialog = await screen.findByRole('dialog')
      await within(dialog).findByRole('option', { name: 'Lab' })
      fireEvent.change(field(dialog, 'Group (optional)'), {
        target: { value: groupId },
      })

      await within(dialog).findByText(emptyText)
      const paidTo = field(dialog, 'Paid to')
      expect(paidTo.disabled).toBe(false)
      expect(describedText(paidTo)).toContain(emptyText)

      pay(dialog, '4')
      await waitFor(() =>
        expect(paidTo.getAttribute('aria-invalid')).toBe('true')
      )
      expect(document.activeElement === paidTo).toBe(true)
      expect(describedText(paidTo)).toContain('Choose who you paid.')
      expect(describedText(paidTo)).toContain(emptyText)
      expect(posts).toHaveLength(0)
    }
  )

  test('changing the group clears a payee who is not a member', async () => {
    serveScope()
    renderSplitwise()
    fireEvent.click(
      await screen.findByRole('button', { name: 'Settle up with Ana' })
    )
    const dialog = await screen.findByRole('dialog')
    await within(dialog).findByRole('option', { name: 'Ana (@ana)' })
    await within(dialog).findByRole('option', { name: 'Lab' })
    expect(field(dialog, 'Paid to').value).toBe(ANA.id)

    fireEvent.change(field(dialog, 'Group (optional)'), {
      target: { value: 'g_1' },
    })
    await within(dialog).findByRole('option', { name: 'Nia (@nia)' })
    await waitFor(() => expect(field(dialog, 'Paid to').value).toBe(''))
    expect(optionNames(field(dialog, 'Paid to'))).toEqual([
      'Choose a member',
      'Ola (@ola)',
      'Nia (@nia)',
    ])

    fireEvent.change(field(dialog, 'Paid to'), { target: { value: 'u_nia' } })
    fireEvent.change(field(dialog, 'Group (optional)'), {
      target: { value: '' },
    })
    await within(dialog).findByRole('option', { name: 'Ana (@ana)' })
    await waitFor(() => expect(field(dialog, 'Paid to').value).toBe(''))
  })

  test('an ex-friend from a balance row shows by name and can be paid', async () => {
    const { posts, handler } = recordPosts()
    serveScope({ 'POST /api/settlements': handler })
    renderSplitwise()
    fireEvent.click(
      await screen.findByRole('button', { name: 'Settle up with Cy' })
    )
    const dialog = await screen.findByRole('dialog')
    await within(dialog).findByRole('option', { name: 'Ana (@ana)' })

    const paidTo = field(dialog, 'Paid to')
    expect(paidTo.value).toBe('u_cy')
    expect(paidTo.selectedOptions[0]?.textContent).toBe('Cy')

    pay(dialog, '5')
    await waitFor(() => expect(posts).toHaveLength(1))
    expect(posts[0]).toEqual({
      to_user_id: 'u_cy',
      amount: { amount: '5', currency: 'USD' },
    })
  })

  test('a group you owe has Settle up, opening with that group and no payee', async () => {
    serveScope({
      'GET /api/balances': () =>
        Response.json({
          ...BALANCES,
          entries: BALANCES.entries.map((entry) =>
            entry.counterparty.type === 'group'
              ? { ...entry, net: usd('-4') }
              : entry
          ),
        }),
    })
    renderSplitwise()
    const groups = await screen.findByRole('region', { name: 'Groups' })
    fireEvent.click(
      await within(groups).findByRole('button', { name: 'Settle up with Lab' })
    )
    const dialog = await screen.findByRole('dialog')
    await within(dialog).findByRole('option', { name: 'Nia (@nia)' })

    expect(field(dialog, 'Group (optional)').value).toBe('g_1')
    expect(field(dialog, 'Paid to').value).toBe('')
    expect(
      (within(dialog).getByLabelText('Amount (USD)') as HTMLInputElement).value
    ).toBe('')
  })

  test('a payee outside the scope gets a scoped message, not "not found"', async () => {
    serveScope({
      'POST /api/settlements': () => apiError(404, 'not found'),
    })
    renderSplitwise()
    fireEvent.click(
      await screen.findByRole('button', { name: 'Settle up with Ana' })
    )
    const dialog = await screen.findByRole('dialog')
    await within(dialog).findByRole('option', { name: 'Ana (@ana)' })
    pay(dialog, '5')

    const alert = await within(dialog).findByRole('alert')
    expect(alert.textContent).toBe(
      "You can't pay Ana in this scope. Choose another group."
    )
  })

  test('a payee outside a chosen group can still be paid with No group', async () => {
    serveScope({
      'POST /api/settlements': () => apiError(404, 'not found'),
    })
    renderSplitwise()
    fireEvent.click(await screen.findByRole('button', { name: 'Settle up' }))
    const dialog = await screen.findByRole('dialog')
    await within(dialog).findByRole('option', { name: 'Lab' })
    fireEvent.change(field(dialog, 'Group (optional)'), {
      target: { value: 'g_1' },
    })
    await within(dialog).findByRole('option', { name: 'Nia (@nia)' })
    fireEvent.change(field(dialog, 'Paid to'), { target: { value: 'u_nia' } })
    pay(dialog, '5')

    const alert = await within(dialog).findByRole('alert')
    expect(alert.textContent).toBe(
      "You can't pay Nia in this scope. Choose another group, or No group."
    )
  })
})

describe('ledger columns', () => {
  const usage: Schemas['UsageEvent'] = {
    id: 'ue_1',
    occurred_at: '2026-11-30T10:00:00Z',
    provider_id: 'p_1',
    model: 'gpt-5',
    borrower: ME,
    lender: ANA,
    resolution: 'resolved',
    cost: usd('0.5'),
    own_resource: false,
    subscription_equivalent: false,
  }

  test.each([
    ['Expenses', 'Expenses', 'Expense Amount Kind Date', 'Amount'],
    ['Activity', 'Usage activity', 'Request Cost Tokens Pricing Date', 'Cost'],
    [
      'Settlements',
      'Settlements',
      'Payment Amount Status Date Actions',
      'Amount',
    ],
  ])(
    '%s puts what and how much first, money aligned to the end',
    async (tab, caption, headers, money) => {
      serve({ 'GET /api/usage': () => Response.json(page([usage])) })
      renderSplitwise()
      openTab(tab)

      const table = await screen.findByRole('table', { name: caption })
      const heads = [...table.querySelectorAll('thead th')]
      expect(heads.map((th) => th.textContent).join(' ')).toBe(headers)
      const moneyHead = heads.find((th) => th.textContent === money)
      expect(moneyHead?.classList.contains('text-end')).toBe(true)
      expect(cell(table, money).classList.contains('text-end')).toBe(true)
    }
  )
})

describe('group rows name their group', () => {
  const LAB = {
    id: 'g_1',
    name: 'Lab',
    member_count: 3,
    my_role: 'member',
    created_at: '2026-10-01T00:00:00Z',
  }
  const usage: Schemas['UsageEvent'] = {
    id: 'ue_1',
    occurred_at: '2026-11-30T10:00:00Z',
    provider_id: 'p_1',
    model: 'gpt-5',
    borrower: ME,
    lender: ANA,
    resolution: 'unresolved_pricing',
    own_resource: false,
    subscription_equivalent: false,
  }

  function serveGroupRows() {
    serve({
      'GET /api/groups': () => Response.json(page([LAB])),
      'GET /api/expenses': () =>
        Response.json(
          page([
            { ...EXPENSE, group_id: 'g_1' },
            { ...EXPENSE, id: 'e_2' },
            { ...EXPENSE, id: 'e_3', group_id: 'g_gone' },
          ])
        ),
      'GET /api/usage': () =>
        Response.json(
          page([
            { ...usage, group_id: 'g_1' },
            { ...usage, id: 'ue_2' },
            { ...usage, id: 'ue_3', group_id: 'g_gone' },
          ])
        ),
      'GET /api/settlements': () =>
        Response.json(
          page([
            { ...TO_ME, group_id: 'g_1' },
            { ...FROM_ME },
            { ...FROM_ME, id: 's_3', group_id: 'g_gone' },
          ])
        ),
    })
  }

  test.each([
    ['Expenses', 'Expenses', 'Expense'],
    ['Activity', 'Usage activity', 'Request'],
    ['Settlements', 'Settlements', 'Payment'],
  ])('%s › %s › %s', async (tab, caption, column) => {
    serveGroupRows()
    renderSplitwise()
    openTab(tab)

    const table = await screen.findByRole('table', { name: caption })
    await waitFor(() =>
      expect(cell(table, column, 0).textContent).toContain('Group: Lab')
    )
    expect(wrapsText(cell(table, column, 0), 'Group: Lab')).toBe(true)
    expect(cell(table, column, 1).textContent).not.toContain('Group')
    expect(cell(table, column, 2).textContent).toContain(
      "A group you're not in"
    )
  })
})

describe('long names wrap instead of being cut', () => {
  test('a balance row', async () => {
    serve()
    renderSplitwise()

    const name = (await screen.findAllByText('Ana')).find((el) =>
      el.closest('li')
    )
    expect(name ? wraps(name) : false).toBe(true)
  })

  test.each([
    ['Expenses', 'Expenses', 'Expense', 0, 'You owe Ana'],
    ['Activity', 'Usage activity', 'Request', 0, 'used Ana'],
    ['Settlements', 'Settlements', 'Payment', 0, 'Ana'],
    ['Settlements', 'Settlements', 'Actions', 1, 'Ana'],
  ])('%s › %s › %s, row %i', async (tab, caption, column, row, text) => {
    serve({
      'GET /api/usage': () =>
        Response.json(
          page([
            {
              id: 'ue_1',
              occurred_at: '2026-11-30T10:00:00Z',
              provider_id: 'p_1',
              model: 'gpt-5',
              borrower: ME,
              lender: ANA,
              resolution: 'unresolved_pricing',
              own_resource: false,
              subscription_equivalent: false,
              tokens: { input: 1, output: 1 },
            },
          ])
        ),
    })
    renderSplitwise()
    openTab(tab)

    const table = await screen.findByRole('table', { name: caption })
    await waitFor(() =>
      expect(wrapsText(cell(table, column, row), text)).toBe(true)
    )
  })
})
