import { describedText } from '@/test/aria'
import { mockFetch } from '@/test/fetch-mock'
import { pageResponse } from '@/test/page'
import { renderPage } from '@/test/render'
import { renderApp, testUser } from '@/test/render-app'
import { wrapsText } from '@/test/wrap'
import { act, fireEvent, screen, waitFor, within } from '@testing-library/react'
import type { components } from '@token-splitwise/sdk'
import { afterEach, describe, expect, mock, test } from 'bun:test'
import { Borrow } from './index'

type Borrowable = components['schemas']['Borrowable']
type ShareRequest = components['schemas']['ShareRequest']

const ana = { id: 'u_ana', handle: 'ana', display_name: 'Ana' }
const me = { id: 'u_me', handle: 'me', display_name: 'Me' }

const usable: Borrowable = {
  provider: {
    id: 'p_claude',
    kind: 'anthropic',
    display_name: 'Claude Team',
    models: [{ id: 'claude-sonnet' }],
  },
  owner: ana,
  via: { type: 'user', id: 'u_ana', display_name: 'Ana' },
  usable: true,
  remaining: { amount: '12.5', currency: 'USD' },
  share: {
    id: 's_1',
    provider: {
      id: 'p_claude',
      kind: 'anthropic',
      display_name: 'Claude Team',
    },
    lender: ana,
    grantee: { type: 'user', id: 'u_me' },
    status: 'active',
    approval_mode: 'auto',
    terms: { ends_at: '2027-01-31T12:00:00Z', models: ['claude-sonnet'] },
    spent: { amount: '7.5', currency: 'USD' },
    requests_used: 3,
    created_at: '2026-11-01T00:00:00Z',
  },
}

const askable: Borrowable = {
  provider: {
    id: 'p_openai',
    kind: 'openai',
    display_name: 'OpenAI Pro',
    models: [{ id: 'gpt-5' }, { id: 'gpt-5-mini' }],
  },
  owner: ana,
  via: { type: 'group', id: 'g_lab', display_name: 'Lab' },
  usable: false,
}

const countered: ShareRequest = {
  id: 'r_1',
  provider_id: 'p_openai',
  requester: me,
  owner: ana,
  status: 'countered',
  terms: { ends_at: '2027-01-31T12:00:00Z', models: ['gpt-5'] },
  counter_terms: {
    ends_at: '2027-01-15T12:00:00Z',
    usd_limit: { amount: '5', currency: 'USD' },
    models: ['gpt-5-mini'],
  },
  created_at: '2026-12-01T00:00:00Z',
}

const lab = {
  id: 'g_lab',
  name: 'Lab',
  member_count: 3,
  my_role: 'member',
  created_at: '2026-10-01T00:00:00Z',
}

type Api = {
  borrow?: (query: URLSearchParams) => Response | Promise<Response>
  outgoing?: () => Response
  post?: (request: Request) => Response | Promise<Response>
  groups?: (query: URLSearchParams) => Response
  members?: (groupId: string) => Response
}

function serve(api: Api) {
  const calls: Request[] = []
  mockFetch((request) => {
    calls.push(request)
    const { pathname, searchParams } = new URL(request.url)
    if (request.method === 'POST') {
      return api.post?.(request) ?? new Response(null, { status: 500 })
    }
    if (pathname === '/api/borrow') {
      return api.borrow?.(searchParams) ?? pageResponse([])
    }
    if (pathname === '/api/groups') {
      return api.groups?.(searchParams) ?? pageResponse([lab])
    }
    const members = pathname.match(/^\/api\/groups\/([^/]+)\/members$/)
    if (members?.[1]) {
      return api.members?.(members[1]) ?? new Response(null, { status: 404 })
    }
    if (
      pathname === '/api/share-requests' &&
      searchParams.get('direction') === 'outgoing'
    ) {
      return api.outgoing?.() ?? pageResponse([])
    }
    return new Response(null, { status: 404 })
  })
  const gets = (path: string) =>
    calls.filter(
      (call) =>
        call.method === 'GET' && new URL(call.url).pathname === `/api${path}`
    ).length
  return { calls, gets }
}

const sharedList = () =>
  screen.findByRole('list', { name: 'Providers shared with you' })
const requestList = () =>
  screen.findByRole('list', { name: 'Your access requests' })
const rowsOf = (list: HTMLElement) => within(list).getAllByRole('listitem')

async function chooseRowAction(row: string, action: string) {
  const trigger = await screen.findByRole('button', {
    name: `More actions for ${row}`,
  })
  fireEvent.keyDown(trigger, { key: 'Enter' })
  const item = await screen.findByRole('menuitem', { name: action })
  await act(async () => {
    fireEvent.click(item)
  })
  return trigger
}

describe('Borrow page', () => {
  test('shows a skeleton while loading, then the shared providers', async () => {
    let release: (response: Response) => void = () => {}
    serve({
      borrow: () =>
        new Promise<Response>((resolve) => {
          release = resolve
        }),
    })
    renderPage(<Borrow />)

    await screen.findByText('Loading shared providers…')
    release(pageResponse([usable, askable]))

    const rows = rowsOf(await sharedList())
    expect(rows.length).toBe(2)
    expect(rows[0]?.textContent).toContain('Claude Team')
    expect(rows[0]?.textContent).toContain('Usable')
    expect(rows[0]?.textContent).toContain('$12.50 left')
    expect(rows[1]?.textContent).toContain('Not shared')
    expect(
      within(rows[0] as HTMLElement).queryByRole('button', { name: /^Ask/ }) ===
        null
    ).toBe(true)
    within(rows[1] as HTMLElement).getByRole('button', {
      name: 'Ask Ana for OpenAI Pro',
    })
  })

  test('an ask-first active share shows On request with Ask, not Active', async () => {
    const { share } = usable
    if (!share) throw new Error('the usable fixture has a share')
    const onRequest: Borrowable = {
      ...usable,
      provider: {
        ...usable.provider,
        id: 'p_claude_lab',
        display_name: 'Claude Lab',
      },
      usable: false,
      share: {
        ...share,
        id: 's_2',
        provider: {
          ...share.provider,
          id: 'p_claude_lab',
          display_name: 'Claude Lab',
        },
        approval_mode: 'ask',
      },
    }
    serve({ borrow: () => pageResponse([onRequest, usable]) })
    renderPage(<Borrow />)

    const rows = rowsOf(await sharedList())
    expect(rows).toHaveLength(2)
    const [askRow, autoRow] = rows as [HTMLElement, HTMLElement]
    expect(askRow.textContent).toContain('On request')
    expect(askRow.textContent).not.toContain('Active')
    within(askRow).getByRole('button', { name: 'Ask Ana for Claude Lab' })
    expect(autoRow.textContent).toContain('Usable')
  })

  test('says when nothing is shared yet', async () => {
    serve({})
    renderPage(<Borrow />)
    await screen.findByText('Nothing is shared with you yet')
    await screen.findByText('No requests yet')
    screen.getByText(
      'When friends or groups make a provider visible to you, it appears here and you can ask for access.'
    )
  })

  test('an empty group filter names the group and points back to everything', async () => {
    serve({
      borrow: (query) => pageResponse(query.get('group_id') ? [] : [usable]),
    })
    renderPage(<Borrow />)

    await sharedList()
    const filter = screen.getByLabelText('Shared through')
    await waitFor(() => expect(filter.hasAttribute('disabled')).toBe(false))
    fireEvent.change(filter, { target: { value: 'g_lab' } })

    await screen.findByText('Nothing is shared in Lab yet')
    screen.getByText(
      'Choose All friends and groups to see everything shared with you.'
    )
    expect(screen.queryByText('Nothing is shared with you yet') === null).toBe(
      true
    )
  })

  test('shows the error and retries on request', async () => {
    let fail = true
    serve({
      borrow: () =>
        fail
          ? Response.json(
              { error: { code: 'internal', message: 'Server is down.' } },
              { status: 500 }
            )
          : pageResponse([usable]),
    })
    renderPage(<Borrow />)

    const alert = await screen.findByRole('alert')
    expect(alert.textContent).toContain("Couldn't load shared providers.")
    expect(alert.textContent).toContain(
      'The server hit a problem. Try again in a moment.'
    )

    fail = false
    fireEvent.click(within(alert).getByRole('button', { name: 'Try again' }))
    await sharedList()
  })

  test('Ask through a group posts its group_id and terms with an Idempotency-Key, then refetches', async () => {
    const posts: { body: unknown; key: string | null }[] = []
    const api = serve({
      borrow: () => pageResponse([askable]),
      post: async (request) => {
        posts.push({
          body: await request.json(),
          key: request.headers.get('Idempotency-Key'),
        })
        return Response.json(countered, { status: 201 })
      },
    })
    renderPage(<Borrow />)

    await sharedList()
    fireEvent.click(
      screen.getByRole('button', { name: 'Ask Ana for OpenAI Pro' })
    )
    const dialog = await screen.findByRole('dialog')
    expect(dialog.textContent).toContain(
      'If accepted, the share goes to the whole group Lab, not only to you: every member can use OpenAI Pro.'
    )
    fireEvent.change(within(dialog).getByLabelText('Ends on'), {
      target: { value: '2099-03-31' },
    })
    fireEvent.change(within(dialog).getByLabelText('USD limit'), {
      target: { value: '20' },
    })
    fireEvent.click(within(dialog).getByLabelText('gpt-5-mini'))
    fireEvent.change(within(dialog).getByLabelText('Message (optional)'), {
      target: { value: 'For the hackathon' },
    })
    const borrowGets = api.gets('/borrow')
    fireEvent.click(
      within(dialog).getByRole('button', { name: 'Send request' })
    )

    await screen.findByText('Request sent to Ana.')
    expect(screen.queryByRole('dialog') === null).toBe(true)
    expect(posts).toHaveLength(1)
    expect(posts[0]?.key).toMatch(/^[0-9a-f-]{36}$/)
    expect(posts[0]?.body).toEqual({
      provider_id: 'p_openai',
      group_id: 'g_lab',
      terms: {
        ends_at: new Date('2099-03-31T23:59:59.999').toISOString(),
        usd_limit: { amount: '20', currency: 'USD' },
        models: ['gpt-5'],
      },
      message: 'For the hackathon',
    })
    await waitFor(() => expect(api.gets('/borrow')).toBe(borrowGets + 1))
  })

  test('Ask through a friendship sends no group_id and no group wording', async () => {
    const bodies: unknown[] = []
    serve({
      borrow: () =>
        pageResponse([
          {
            ...askable,
            via: { type: 'user', id: 'u_ana', display_name: 'Ana' },
          },
        ]),
      post: async (request) => {
        bodies.push(await request.json())
        return Response.json(countered, { status: 201 })
      },
    })
    renderPage(<Borrow />)

    await sharedList()
    fireEvent.click(
      screen.getByRole('button', { name: 'Ask Ana for OpenAI Pro' })
    )
    const dialog = await screen.findByRole('dialog')
    expect(dialog.textContent).not.toContain('whole group')
    fireEvent.click(
      within(dialog).getByRole('button', { name: 'Send request' })
    )

    await screen.findByText('Request sent to Ana.')
    expect(bodies).toHaveLength(1)
    expect(Object.keys(bodies[0] as object)).toEqual(['provider_id', 'terms'])
  })

  test('a retried Ask reuses its Idempotency-Key', async () => {
    const keys: (string | null)[] = []
    serve({
      borrow: () => pageResponse([askable]),
      post: (request) => {
        keys.push(request.headers.get('Idempotency-Key'))
        return keys.length === 1
          ? Response.json(
              { error: { code: 'unavailable', message: 'Try later.' } },
              { status: 503 }
            )
          : Response.json(countered, { status: 201 })
      },
    })
    renderPage(<Borrow />)

    await sharedList()
    fireEvent.click(
      screen.getByRole('button', { name: 'Ask Ana for OpenAI Pro' })
    )
    const dialog = await screen.findByRole('dialog')
    const send = within(dialog).getByRole('button', { name: 'Send request' })

    fireEvent.click(send)
    expect((await within(dialog).findByRole('alert')).textContent).toBe(
      'The server is busy. Try again in a few seconds.'
    )
    fireEvent.click(send)

    await screen.findByText('Request sent to Ana.')
    expect(keys).toHaveLength(2)
    expect(keys[1]).toBe(keys[0] as string)
  })

  test('an Ask whose key was reused with another body says so', async () => {
    serve({
      borrow: () => pageResponse([askable]),
      post: () =>
        Response.json(
          {
            error: {
              code: 'idempotency_conflict',
              message: 'Idempotency-Key reused with a different body.',
            },
          },
          { status: 409 }
        ),
    })
    renderPage(<Borrow />)

    await sharedList()
    fireEvent.click(
      screen.getByRole('button', { name: 'Ask Ana for OpenAI Pro' })
    )
    const dialog = await screen.findByRole('dialog')
    fireEvent.click(
      within(dialog).getByRole('button', { name: 'Send request' })
    )

    expect((await within(dialog).findByRole('alert')).textContent).toBe(
      'This request was already sent with different data. Close the dialog and try again.'
    )
  })

  test('an Ask for a provider no longer shared says so', async () => {
    serve({
      borrow: () => pageResponse([askable]),
      post: () =>
        Response.json(
          { error: { code: 'not_found', message: 'not found' } },
          { status: 404 }
        ),
    })
    renderPage(<Borrow />)

    await sharedList()
    fireEvent.click(
      screen.getByRole('button', { name: 'Ask Ana for OpenAI Pro' })
    )
    const dialog = await screen.findByRole('dialog')
    fireEvent.click(
      within(dialog).getByRole('button', { name: 'Send request' })
    )

    expect((await within(dialog).findByRole('alert')).textContent).toBe(
      'Ana no longer shares OpenAI Pro with you. Close this and refresh.'
    )
  })

  test('Ask rejects a limit that is not above zero', async () => {
    const api = serve({ borrow: () => pageResponse([askable]) })
    renderPage(<Borrow />)

    await sharedList()
    fireEvent.click(
      screen.getByRole('button', { name: 'Ask Ana for OpenAI Pro' })
    )
    const dialog = await screen.findByRole('dialog')
    fireEvent.change(within(dialog).getByLabelText('USD limit'), {
      target: { value: '0' },
    })
    fireEvent.click(
      within(dialog).getByRole('button', { name: 'Send request' })
    )

    await within(dialog).findByText(
      'USD limit must be above zero, under one billion, with at most 9 decimals.'
    )
    expect(api.calls.some((call) => call.method === 'POST')).toBe(false)
  })

  test('requests still say whose provider it is when the shared list fails', async () => {
    serve({
      borrow: () =>
        Response.json(
          { error: { code: 'internal', message: 'Server is down.' } },
          { status: 500 }
        ),
      outgoing: () => pageResponse([countered]),
    })
    renderPage(<Borrow />)

    const [row] = rowsOf(await requestList())
    if (!row) throw new Error('the countered request is listed')
    within(row).getByText("Ana's provider")
    expect(row.textContent).toContain('Name unavailable')
    expect(row.textContent).toContain('Asked Ana')
    fireEvent.click(
      within(row).getByRole('button', {
        name: "Review counter-offer for Ana's provider",
      })
    )
    const dialog = await screen.findByRole('alertdialog')
    within(dialog).getByText("Accept Ana's counter-offer for Ana's provider?")
  })

  test('accepting a counter-offer shows its terms and posts accept', async () => {
    const posted: string[] = []
    const api = serve({
      borrow: () => pageResponse([askable]),
      outgoing: () => pageResponse([countered]),
      post: (request) => {
        posted.push(new URL(request.url).pathname)
        return Response.json({ ...countered, status: 'accepted' })
      },
    })
    renderPage(<Borrow />)

    const requests = await requestList()
    expect(requests.textContent).toContain('OpenAI Pro')
    expect(requests.textContent).toContain('Counter-offer')
    expect(requests.textContent).not.toContain('for group')
    fireEvent.click(
      within(requests).getByRole('button', {
        name: 'Review counter-offer for OpenAI Pro',
      })
    )

    const dialog = await screen.findByRole('alertdialog')
    within(dialog).getByText("Accept Ana's counter-offer for OpenAI Pro?")
    expect(dialog.textContent).not.toContain('whole group')
    expect(dialog.textContent).toContain('$5.00')
    expect(dialog.textContent).toContain('gpt-5-mini')

    const outgoingGets = api.gets('/share-requests')
    fireEvent.click(
      within(dialog).getByRole('button', { name: 'Accept counter-offer' })
    )

    await screen.findByText("Accepted Ana's counter-offer.")
    expect(posted).toEqual(['/api/share-requests/r_1/accept'])
    await waitFor(() =>
      expect(api.gets('/share-requests')).toBe(outgoingGets + 1)
    )
  })

  test('a group request names the group and says the whole group gets access', async () => {
    serve({
      borrow: () => pageResponse([askable]),
      outgoing: () =>
        pageResponse([{ ...countered, group: { id: 'g_lab', name: 'Lab' } }]),
    })
    renderPage(<Borrow />)

    const requests = await requestList()
    expect(requests.textContent).toContain('for group Lab')
    fireEvent.click(
      within(requests).getByRole('button', {
        name: 'Review counter-offer for OpenAI Pro',
      })
    )

    const dialog = await screen.findByRole('alertdialog')
    expect(dialog.textContent).toContain(
      'Access starts on these terms for the whole group Lab: every member can use OpenAI Pro.'
    )
  })

  test('declining a counter-offer posts decline', async () => {
    const posted: string[] = []
    serve({
      borrow: () => pageResponse([askable]),
      outgoing: () => pageResponse([countered]),
      post: (request) => {
        posted.push(new URL(request.url).pathname)
        return Response.json({ ...countered, status: 'declined' })
      },
    })
    renderPage(<Borrow />)

    await chooseRowAction('OpenAI Pro', 'Decline counter-offer')
    const dialog = await screen.findByRole('alertdialog', {
      name: "Decline Ana's counter-offer for OpenAI Pro?",
    })
    fireEvent.click(
      within(dialog).getByRole('button', { name: 'Decline counter-offer' })
    )

    await screen.findByText("Declined Ana's counter-offer.")
    expect(posted).toEqual(['/api/share-requests/r_1/decline'])
  })

  test('cancelling a decline returns focus to the row menu', async () => {
    serve({
      borrow: () => pageResponse([askable]),
      outgoing: () => pageResponse([countered]),
    })
    renderPage(<Borrow />)

    const trigger = await chooseRowAction('OpenAI Pro', 'Decline counter-offer')
    const dialog = await screen.findByRole('alertdialog')
    await act(async () => {
      fireEvent.click(within(dialog).getByRole('button', { name: 'Cancel' }))
    })

    await waitFor(() => expect(document.activeElement === trigger).toBe(true))
  })

  test('a failed counter-offer response keeps the dialog open with the reason', async () => {
    serve({
      borrow: () => pageResponse([askable]),
      outgoing: () => pageResponse([countered]),
      post: () =>
        Response.json(
          {
            error: {
              code: 'conflict',
              message: 'This request is no longer open.',
            },
          },
          { status: 409 }
        ),
    })
    renderPage(<Borrow />)

    fireEvent.click(
      await screen.findByRole('button', {
        name: 'Review counter-offer for OpenAI Pro',
      })
    )
    const dialog = await screen.findByRole('alertdialog')
    fireEvent.click(
      within(dialog).getByRole('button', { name: 'Accept counter-offer' })
    )

    expect((await within(dialog).findByRole('alert')).textContent).toBe(
      'This request is no longer open.'
    )
  })

  test('a counter-offer already decided elsewhere refreshes the request list', async () => {
    let decided = false
    serve({
      borrow: () => pageResponse([askable]),
      outgoing: () =>
        pageResponse([
          decided ? { ...countered, status: 'accepted' } : countered,
        ]),
      post: () => {
        decided = true
        return Response.json(
          {
            error: {
              code: 'conflict',
              message: 'This request is no longer open.',
            },
          },
          { status: 409 }
        )
      },
    })
    renderPage(<Borrow />)

    fireEvent.click(
      await screen.findByRole('button', {
        name: 'Review counter-offer for OpenAI Pro',
      })
    )
    const dialog = await screen.findByRole('alertdialog')
    fireEvent.click(
      within(dialog).getByRole('button', { name: 'Accept counter-offer' })
    )
    await within(dialog).findByRole('alert')

    const requests = screen.getByRole('list', {
      name: 'Your access requests',
      hidden: true,
    })
    await waitFor(() => expect(requests.textContent).toContain('Accepted'))
    expect(
      within(requests).queryByRole('button', {
        name: 'Review counter-offer for OpenAI Pro',
        hidden: true,
      }) === null
    ).toBe(true)
  })

  test('an Ask refused because a request is already open refreshes the list', async () => {
    let asked = false
    serve({
      borrow: () =>
        pageResponse([
          asked ? { ...askable, pending_request_id: 'r_1' } : askable,
        ]),
      post: () => {
        asked = true
        return Response.json(
          {
            error: {
              code: 'conflict',
              message: 'You already asked for this provider.',
            },
          },
          { status: 409 }
        )
      },
    })
    renderPage(<Borrow />)

    await sharedList()
    fireEvent.click(
      screen.getByRole('button', { name: 'Ask Ana for OpenAI Pro' })
    )
    const dialog = await screen.findByRole('dialog')
    fireEvent.click(
      within(dialog).getByRole('button', { name: 'Send request' })
    )
    await within(dialog).findByRole('alert')

    const list = screen.getByRole('list', {
      name: 'Providers shared with you',
      hidden: true,
    })
    await waitFor(() => expect(list.textContent).toContain('Requested'))
  })

  test('the group filter lists groups from every page', async () => {
    serve({
      groups: (query) =>
        query.get('cursor') === 'p2'
          ? pageResponse([{ ...lab, id: 'g_ops', name: 'Ops' }])
          : Response.json({ items: [lab], next_cursor: 'p2' }),
    })
    renderPage(<Borrow />)

    const filter = screen.getByLabelText('Shared through')
    await waitFor(() => expect(filter.hasAttribute('disabled')).toBe(false))
    expect(
      within(filter)
        .getAllByRole('option')
        .map((option) => option.textContent)
    ).toEqual(['All friends and groups', 'Lab', 'Ops'])
  })

  test('the group filter says so when its groups cannot be listed', async () => {
    let calls = 0
    serve({
      groups: () => {
        calls++
        return Response.json({ items: [lab], next_cursor: `p${calls}` })
      },
    })
    renderPage(<Borrow />)

    await screen.findByText("Couldn't load your groups.")
    expect(calls).toBe(20)
    expect(describedText(screen.getByLabelText('Shared through'))).toContain(
      "Couldn't load your groups."
    )
  })

  test('filtering by group sends group_id', async () => {
    const groupIds: (string | null)[] = []
    serve({
      borrow: (query) => {
        groupIds.push(query.get('group_id'))
        return pageResponse([askable])
      },
    })
    renderPage(<Borrow />)

    await sharedList()
    const filter = screen.getByLabelText('Shared through')
    await waitFor(() => expect(filter.hasAttribute('disabled')).toBe(false))
    fireEvent.change(filter, { target: { value: 'g_lab' } })

    await waitFor(() => expect(groupIds).toContain('g_lab'))
    expect(groupIds[0]).toBeNull()
  })

  test('a filtered group that drops out of the options shows every group again', async () => {
    let left = false
    const groupIds: (string | null)[] = []
    serve({
      borrow: (query) => {
        groupIds.push(query.get('group_id'))
        return pageResponse(query.get('group_id') ? [] : [usable])
      },
      groups: () => pageResponse(left ? [] : [lab]),
    })
    const { queryClient } = renderPage(<Borrow />)

    await sharedList()
    const filter = screen.getByLabelText('Shared through') as HTMLSelectElement
    await waitFor(() => expect(filter.hasAttribute('disabled')).toBe(false))
    fireEvent.change(filter, { target: { value: 'g_lab' } })
    await screen.findByText('Nothing is shared in Lab yet')

    left = true
    const before = groupIds.length
    void queryClient.invalidateQueries({ queryKey: ['groups'] })

    await waitFor(() => expect(filter.value).toBe(''))
    await screen.findByText('Claude Team')
    expect(groupIds.slice(before)).not.toContain('g_lab')
  })

  test('a group the server says you left drops out of the filter', async () => {
    let left = false
    const api = serve({
      borrow: (query) => {
        if (!query.get('group_id')) return pageResponse([usable])
        left = true
        return Response.json(
          { error: { code: 'not_found', message: 'Group not found.' } },
          { status: 404 }
        )
      },
      groups: () => pageResponse(left ? [] : [lab]),
    })
    renderPage(<Borrow />)

    await sharedList()
    const filter = screen.getByLabelText('Shared through') as HTMLSelectElement
    await waitFor(() => expect(filter.hasAttribute('disabled')).toBe(false))
    const groupsBefore = api.gets('/groups')
    fireEvent.change(filter, { target: { value: 'g_lab' } })

    await waitFor(() => expect(filter.value).toBe(''))
    await screen.findByText('Claude Team')
    expect(api.gets('/groups')).toBeGreaterThan(groupsBefore)
    expect(screen.queryByText("Couldn't load shared providers.") === null).toBe(
      true
    )
  })
})

describe('using a provider shared with you', () => {
  afterEach(() => {
    Reflect.deleteProperty(navigator, 'clipboard')
  })

  const twoModels: Borrowable = {
    ...usable,
    share: {
      ...usable.share!,
      terms: {
        ...usable.share!.terms,
        models: ['claude-sonnet', 'claude-haiku'],
      },
    },
  }

  function serveApp() {
    mockFetch((request) => {
      const { pathname } = new URL(request.url)
      if (pathname === '/api/me') return Response.json(testUser)
      if (pathname === '/api/borrow') return pageResponse([twoModels, askable])
      return pageResponse([])
    })
  }

  test('only a usable row offers Use', async () => {
    serve({ borrow: () => pageResponse([usable, askable]) })
    renderPage(<Borrow />)

    const list = await sharedList()
    within(list).getByRole('button', { name: 'Use Claude Team' })
    expect(
      within(list).queryByRole('button', { name: 'Use OpenAI Pro' }) === null
    ).toBe(true)
  })

  test('Use lists the model ids and names OpenCode shows, copies an id and links to Connect OpenCode', async () => {
    const writeText = mock(async (_text: string) => {})
    Object.defineProperty(navigator, 'clipboard', {
      value: { writeText },
      configurable: true,
    })
    serveApp()
    const { router } = renderApp('/borrow')

    fireEvent.click(
      within(await sharedList()).getByRole('button', {
        name: 'Use Claude Team',
      })
    )
    const dialog = await screen.findByRole('dialog', {
      name: 'Use Claude Team in OpenCode',
    })
    expect(
      [...dialog.querySelectorAll('code')].map((code) => code.textContent)
    ).toEqual(['s_1/claude-sonnet', 's_1/claude-haiku'])
    within(dialog).getByText("claude-sonnet · ana's Claude Team")
    within(dialog).getByText("claude-haiku · ana's Claude Team")
    expect(wrapsText(dialog, "claude-haiku · ana's Claude Team")).toBe(true)
    expect(wrapsText(dialog, 's_1/claude-haiku')).toBe(true)

    fireEvent.click(
      within(dialog).getByRole('button', { name: 'Copy s_1/claude-haiku' })
    )
    await waitFor(() => expect(writeText.mock.calls.length).toBe(1))
    expect(writeText.mock.calls[0]?.[0]).toBe('s_1/claude-haiku')
    await screen.findByText('Model id copied.')

    const link = within(dialog).getByRole('link', {
      name: 'Connect OpenCode in Settings',
    })
    expect(link.getAttribute('href')).toBe('/settings?tab=api-keys')
    fireEvent.click(link)
    await screen.findByRole('tab', { name: 'API keys', selected: true })
    expect(router.state.location.pathname).toBe('/settings')
  })
})

describe('group members on Borrow', () => {
  const member = (user: typeof ana, role: string) => ({
    user,
    role,
    joined_at: '2026-10-01T00:00:00Z',
  })

  test('a group row lists its members only when opened, and Escape returns focus', async () => {
    const { gets } = serve({
      borrow: () => pageResponse([usable, askable]),
      members: (groupId) =>
        groupId === 'g_lab'
          ? pageResponse([member(ana, 'owner'), member(me, 'member')])
          : new Response(null, { status: 404 }),
    })
    renderPage(<Borrow />)

    const list = await sharedList()
    expect(
      within(list).queryAllByRole('button', { name: /^Members of/ }).length
    ).toBe(1)
    const trigger = within(list).getByRole('button', {
      name: 'Members of Lab',
    })
    expect(trigger.getAttribute('aria-expanded')).toBe('false')
    expect(gets('/groups/g_lab/members')).toBe(0)

    fireEvent.click(trigger)
    const popover = await screen.findByRole('dialog', {
      name: 'Members of Lab',
    })
    await within(popover).findByText('Ana')
    within(popover).getByText('@ana')
    within(popover).getByText('Me')
    expect(wrapsText(popover, 'Ana')).toBe(true)
    expect(trigger.getAttribute('aria-expanded')).toBe('true')
    expect(gets('/groups/g_lab/members')).toBe(1)

    fireEvent.keyDown(popover, { key: 'Escape' })
    await waitFor(() =>
      expect(
        screen.queryByRole('dialog', { name: 'Members of Lab' }) === null
      ).toBe(true)
    )
    expect(document.activeElement === trigger).toBe(true)
  })

  test('says so when the members cannot be loaded', async () => {
    serve({
      borrow: () => pageResponse([askable]),
      members: () =>
        Response.json(
          { error: { code: 'not_found', message: 'Group not found.' } },
          { status: 404 }
        ),
    })
    renderPage(<Borrow />)

    fireEvent.click(
      within(await sharedList()).getByRole('button', {
        name: 'Members of Lab',
      })
    )
    const popover = await screen.findByRole('dialog', {
      name: 'Members of Lab',
    })
    await within(popover).findByText("Couldn't load members.")
  })
})

describe('long names wrap instead of being cut', () => {
  test.each([
    ['Providers shared with you', 'provider', 0, 'Claude Team'],
    ['Providers shared with you', 'owner', 0, 'Ana'],
    ['Providers shared with you', 'shared through', 1, 'Lab'],
    ['Providers shared with you', 'models', 0, 'claude-sonnet'],
    ['Your access requests', 'provider', 0, 'OpenAI Pro'],
    ['Your access requests', 'group', 0, 'Lab'],
    ['Your access requests', 'owner', 0, 'Ana'],
  ])('%s › %s, row %i: %s', async (label, _field, row, text) => {
    serve({
      borrow: () => pageResponse([usable, askable]),
      outgoing: () =>
        pageResponse([{ ...countered, group: { id: 'g_lab', name: 'Lab' } }]),
    })
    renderPage(<Borrow />)

    const list = await screen.findByRole('list', { name: label })
    await waitFor(() =>
      expect(wrapsText(rowsOf(list)[row] as HTMLElement, text)).toBe(true)
    )
  })
})
