import { describedText } from '@/test/aria'
import { mockFetch } from '@/test/fetch-mock'
import { pageResponse } from '@/test/page'
import { renderPage } from '@/test/render'
import { cell, wrapsText } from '@/test/wrap'
import { fireEvent, screen, waitFor, within } from '@testing-library/react'
import type { components } from '@token-splitwise/sdk'
import { describe, expect, test } from 'bun:test'
import { Lend } from './index'

type Provider = components['schemas']['Provider']
type Share = components['schemas']['Share']
type ShareRequest = components['schemas']['ShareRequest']

const me = { id: 'u_me', handle: 'me', display_name: 'Me' }
const bob = { id: 'u_bob', handle: 'bob', display_name: 'Bob' }

const claude: Provider = {
  id: 'p_claude',
  kind: 'anthropic',
  display_name: 'Claude Team',
  models: [{ id: 'claude-sonnet' }, { id: 'claude-haiku' }],
  visibility: 'friends',
  subscription: false,
  credential_set: true,
  created_at: '2026-11-01T00:00:00Z',
}

const activeShare: Share = {
  id: 's_1',
  provider: { id: 'p_claude', kind: 'anthropic', display_name: 'Claude Team' },
  lender: me,
  grantee: { type: 'user', id: 'u_bob', display_name: 'Bob' },
  status: 'active',
  approval_mode: 'auto',
  terms: {
    ends_at: '2099-01-31T12:00:00Z',
    usd_limit: { amount: '20', currency: 'USD' },
    models: ['claude-sonnet'],
  },
  spent: { amount: '7.5', currency: 'USD' },
  requests_used: 3,
  created_at: '2026-11-02T00:00:00Z',
}

const pendingRequest: ShareRequest = {
  id: 'r_1',
  provider_id: 'p_claude',
  requester: bob,
  owner: me,
  status: 'pending',
  terms: {
    ends_at: '2099-02-28T12:00:00Z',
    usd_limit: { amount: '50', currency: 'USD' },
    models: ['claude-sonnet', 'claude-haiku'],
  },
  message: 'For the hackathon',
  created_at: '2026-12-01T00:00:00Z',
}

type Mutation = {
  method: string
  path: string
  body: unknown
  idempotencyKey: string | null
}

type Api = {
  providers?: () => Response | Promise<Response>
  shares?: (status: string | null) => Response
  incoming?: () => Response
  groups?: () => Response
  mutate?: (mutation: Mutation) => Response
}

function serve(api: Api) {
  const gets: URL[] = []
  const mutations: Mutation[] = []
  mockFetch(async (request) => {
    const url = new URL(request.url)
    if (request.method !== 'GET') {
      const text = await request.text()
      const mutation = {
        method: request.method,
        path: url.pathname,
        body: text ? JSON.parse(text) : undefined,
        idempotencyKey: request.headers.get('Idempotency-Key'),
      }
      mutations.push(mutation)
      return api.mutate?.(mutation) ?? new Response(null, { status: 500 })
    }
    gets.push(url)
    switch (url.pathname) {
      case '/api/providers':
        return api.providers?.() ?? pageResponse([claude])
      case '/api/shares':
        return api.shares?.(url.searchParams.get('status')) ?? pageResponse([])
      case '/api/share-requests':
        if (url.searchParams.get('direction') !== 'incoming') break
        return api.incoming?.() ?? pageResponse([])
      case '/api/friends':
        return pageResponse([
          {
            user: bob,
            since: '2026-01-01T00:00:00Z',
            net: { amount: '0', currency: 'USD' },
          },
        ])
      case '/api/groups':
        if (api.groups) return api.groups()
        return pageResponse([
          {
            id: 'g_lab',
            name: 'Lab',
            member_count: 3,
            my_role: 'owner',
            created_at: '2026-01-01T00:00:00Z',
          },
        ])
    }
    return new Response(null, { status: 404 })
  })
  const countGets = (path: string) =>
    gets.filter((url) => url.pathname === `/api${path}`).length
  return { gets, mutations, countGets }
}

const table = (name: string) => screen.findByRole('table', { name })
const rowsOf = (element: HTMLElement) =>
  within(element).getAllByRole('row').slice(1)

// A failing matcher on a happy-dom node makes bun:test serialise the whole
// DOM graph (over 1 GB), so DOM assertions compare booleans and counts.
const closed = (role: 'dialog' | 'alertdialog') =>
  waitFor(() => expect(screen.queryByRole(role) === null).toBe(true))

const change = (container: HTMLElement, label: string, value: string) =>
  fireEvent.change(within(container).getByLabelText(label), {
    target: { value },
  })

describe('Lend lists', () => {
  test('shows a skeleton while loading, then providers, shares and requests', async () => {
    let release: (response: Response) => void = () => {}
    serve({
      providers: () =>
        new Promise<Response>((resolve) => {
          release = resolve
        }),
      shares: () => pageResponse([activeShare]),
      incoming: () => pageResponse([pendingRequest]),
    })
    renderPage(<Lend />)

    await screen.findByText('Loading your providers…')
    release(pageResponse([claude]))

    const [provider] = rowsOf(await table('Your providers'))
    expect(provider?.textContent).toContain('Claude Team')
    expect(provider?.textContent).toContain('Anthropic')
    expect(provider?.textContent).toContain('Stored')

    const [share] = rowsOf(await table('Your shares'))
    expect(share?.textContent).toContain('Bob')
    expect(share?.textContent).toContain('Active')
    expect(share?.textContent).toContain('$7.50 of $20.00')

    const [request] = rowsOf(await table('Requests for your providers'))
    expect(request?.textContent).toContain('Claude Team')
    expect(request?.textContent).toContain('$50.00')
    expect(request?.textContent).toContain('For the hackathon')
  })

  test('says what is empty in each section', async () => {
    serve({ providers: () => pageResponse([]) })
    renderPage(<Lend />)

    await screen.findByText('No providers yet')
    await screen.findByText('No shares yet')
    await screen.findByText('No requests')
    expect(
      (
        screen.getByRole('button', {
          name: 'Share a provider',
        }) as HTMLButtonElement
      ).disabled
    ).toBe(true)
  })

  test('shows the error and retries on request', async () => {
    let fail = true
    serve({
      providers: () =>
        fail
          ? Response.json(
              { error: { code: 'internal', message: 'Server is down.' } },
              { status: 500 }
            )
          : pageResponse([claude]),
    })
    renderPage(<Lend />)

    const alert = await screen.findByRole('alert')
    expect(alert.textContent).toContain("Couldn't load your providers.")
    expect(alert.textContent).toContain(
      'The server hit a problem. Try again in a moment.'
    )

    fail = false
    fireEvent.click(within(alert).getByRole('button', { name: 'Try again' }))
    await table('Your providers')
  })

  test('filters shares by status', async () => {
    const api = serve({})
    renderPage(<Lend />)

    await screen.findByText('No shares yet')
    change(document.body, 'Status', 'paused')

    await screen.findByText('No shares with this status')
    expect(
      api.gets
        .filter((url) => url.pathname === '/api/shares')
        .map((url) => url.searchParams.get('status'))
    ).toEqual([null, 'paused'])
  })
})

describe('Providers', () => {
  const secret = 'synthetic-upstream-credential'

  test('flags a provider whose credential is missing and jumps to re-entering it', async () => {
    const broken: Provider = {
      ...claude,
      id: 'p_broken',
      display_name: 'Broken Key',
      credential_set: false,
    }
    serve({ providers: () => pageResponse([claude, broken]) })
    renderPage(<Lend />)

    const [ok, missing] = rowsOf(await table('Your providers'))
    const flag = /^Credential missing or unreadable/
    expect(within(ok!).queryByRole('button', { name: flag }) === null).toBe(
      true
    )
    const opener = within(missing!).getByRole('button', {
      name: 'Credential missing or unreadable — re-enter it for Broken Key',
    })
    opener.focus()
    fireEvent.click(opener)

    const dialog = await screen.findByRole('dialog')
    const credential = within(dialog).getByLabelText('API key')
    await waitFor(() =>
      expect(document.activeElement === credential).toBe(true)
    )
    expect((credential as HTMLInputElement).value).toBe('')

    fireEvent.keyDown(credential, { key: 'Escape' })
    await closed('dialog')
    await waitFor(() =>
      expect(
        document.activeElement ===
          within(missing!).getByRole('button', { name: flag })
      ).toBe(true)
    )
  })

  test('creates a provider and never renders the API key back', async () => {
    let providers = [claude]
    const created: Provider = {
      id: 'p_openai',
      kind: 'openai',
      display_name: 'OpenAI Pro',
      models: [{ id: 'gpt-5' }, { id: 'gpt-5-mini' }],
      visibility: 'private',
      subscription: false,
      credential_set: true,
      created_at: '2026-12-02T00:00:00Z',
    }
    const api = serve({
      providers: () => pageResponse(providers),
      mutate: () => {
        providers = [claude, created]
        return Response.json(created, { status: 201 })
      },
    })
    renderPage(<Lend />)

    await table('Your providers')
    fireEvent.click(screen.getByRole('button', { name: 'Add provider' }))
    const dialog = await screen.findByRole('dialog')
    const key = within(dialog).getByLabelText('API key') as HTMLInputElement
    expect(key.type).toBe('password')
    expect(key.autocomplete).toBe('off')

    change(dialog, 'Provider type', 'openai')
    change(dialog, 'Name', 'OpenAI Pro')
    change(dialog, 'API key', secret)
    change(dialog, 'Models', 'gpt-5, gpt-5-mini gpt-5')
    fireEvent.click(
      within(dialog).getByRole('button', { name: 'Add provider' })
    )

    await closed('dialog')
    expect(api.mutations).toEqual([
      {
        method: 'POST',
        path: '/api/providers',
        body: {
          kind: 'openai',
          display_name: 'OpenAI Pro',
          credential: secret,
          models: ['gpt-5', 'gpt-5-mini'],
          visibility: 'private',
          subscription: false,
        },
        idempotencyKey: null,
      },
    ])
    await screen.findByText('OpenAI Pro added.')
    await waitFor(() =>
      expect(
        rowsOf(screen.getByRole('table', { name: 'Your providers' })).length
      ).toBe(2)
    )

    fireEvent.click(screen.getByRole('button', { name: 'Edit OpenAI Pro' }))
    const edit = await screen.findByRole('dialog')
    expect(
      (within(edit).getByLabelText('API key') as HTMLInputElement).value
    ).toBe('')
    const values = [...document.querySelectorAll('input')].map(
      (input) => input.value
    )
    expect(values).not.toContain(secret)
    expect(document.body.innerHTML).not.toContain(secret)
  })

  test('an OpenAI-compatible provider needs a base URL and groups need a pick', async () => {
    const api = serve({
      mutate: ({ body }) =>
        Response.json({ ...claude, ...(body as object) }, { status: 201 }),
    })
    renderPage(<Lend />)

    await table('Your providers')
    fireEvent.click(screen.getByRole('button', { name: 'Add provider' }))
    const dialog = await screen.findByRole('dialog')
    change(dialog, 'Provider type', 'openai_compatible')
    change(dialog, 'Name', 'Local')
    change(dialog, 'API key', secret)
    change(dialog, 'Models', 'llama')
    change(dialog, 'Visible to', 'groups')
    const submit = within(dialog).getByRole('button', { name: 'Add provider' })
    fireEvent.click(submit)

    await within(dialog).findByText(
      'Base URL must be a full URL, like https://example.com/v1.'
    )
    within(dialog).getByText('Choose at least one group.')
    expect(api.mutations).toHaveLength(0)

    change(dialog, 'Base URL', 'https://llm.example.com/v1')
    fireEvent.click(await within(dialog).findByLabelText('Lab'))
    fireEvent.click(submit)

    await waitFor(() => expect(api.mutations).toHaveLength(1))
    expect(api.mutations[0]?.body).toEqual({
      kind: 'openai_compatible',
      display_name: 'Local',
      base_url: 'https://llm.example.com/v1',
      credential: secret,
      models: ['llama'],
      visibility: 'groups',
      subscription: false,
      visible_group_ids: ['g_lab'],
    })
  })

  test('links a failed group list to the Groups field', async () => {
    serve({ groups: () => new Response(null, { status: 500 }) })
    renderPage(<Lend />)

    await table('Your providers')
    fireEvent.click(screen.getByRole('button', { name: 'Add provider' }))
    const dialog = await screen.findByRole('dialog')
    change(dialog, 'Visible to', 'groups')

    await within(dialog).findByText("Couldn't load your groups.")
    expect(
      describedText(within(dialog).getByRole('group', { name: 'Groups' }))
    ).toContain("Couldn't load your groups.")
  })

  test('maps server field errors onto the form', async () => {
    serve({
      mutate: () =>
        Response.json(
          {
            error: {
              code: 'validation_failed',
              message: 'Validation failed.',
              fields: { base_url: 'Private addresses are not allowed.' },
            },
          },
          { status: 400 }
        ),
    })
    renderPage(<Lend />)

    await table('Your providers')
    fireEvent.click(screen.getByRole('button', { name: 'Add provider' }))
    const dialog = await screen.findByRole('dialog')
    change(dialog, 'Provider type', 'openai_compatible')
    change(dialog, 'Name', 'Local')
    change(dialog, 'API key', secret)
    change(dialog, 'Models', 'llama')
    change(dialog, 'Base URL', 'https://10.0.0.1/v1')
    fireEvent.click(
      within(dialog).getByRole('button', { name: 'Add provider' })
    )

    await within(dialog).findByText('Private addresses are not allowed.')
    expect(within(dialog).queryByRole('alert') === null).toBe(true)
  })

  test('a rate-limited create says how long to wait', async () => {
    serve({
      mutate: () =>
        Response.json(
          {
            error: {
              code: 'rate_limited',
              message: 'too many requests; retry later',
            },
          },
          { status: 429, headers: { 'Retry-After': '60' } }
        ),
    })
    renderPage(<Lend />)

    await table('Your providers')
    fireEvent.click(screen.getByRole('button', { name: 'Add provider' }))
    const dialog = await screen.findByRole('dialog')
    change(dialog, 'Name', 'Claude Two')
    change(dialog, 'API key', secret)
    change(dialog, 'Models', 'claude-opus')
    fireEvent.click(
      within(dialog).getByRole('button', { name: 'Add provider' })
    )

    const alert = await within(dialog).findByRole('alert')
    expect(alert.textContent).toBe('Too many requests. Try again in 1 minute.')
  })

  test('a subscription plan is sent as such and badged in the table', async () => {
    let providers = [claude]
    const plan: Provider = {
      id: 'p_max',
      kind: 'anthropic',
      display_name: 'Claude Max',
      models: [{ id: 'claude-opus' }],
      visibility: 'private',
      subscription: true,
      credential_set: true,
      created_at: '2026-12-02T00:00:00Z',
    }
    const api = serve({
      providers: () => pageResponse(providers),
      mutate: () => {
        providers = [claude, plan]
        return Response.json(plan, { status: 201 })
      },
    })
    renderPage(<Lend />)

    await table('Your providers')
    fireEvent.click(screen.getByRole('button', { name: 'Add provider' }))
    const dialog = await screen.findByRole('dialog')
    const checkbox = within(dialog).getByLabelText(
      'Subscription plan'
    ) as HTMLInputElement
    expect(checkbox.type).toBe('checkbox')
    expect(checkbox.checked).toBe(false)
    const help = (checkbox.getAttribute('aria-describedby') ?? '')
      .split(' ')
      .map((id) => document.getElementById(id)?.textContent ?? '')
      .join(' ')
    expect(help).toContain(
      "Usage is valued at API prices for reference; it isn't what you pay for the plan."
    )

    change(dialog, 'Name', 'Claude Max')
    change(dialog, 'API key', secret)
    change(dialog, 'Models', 'claude-opus')
    fireEvent.click(checkbox)
    fireEvent.click(
      within(dialog).getByRole('button', { name: 'Add provider' })
    )

    await closed('dialog')
    expect(api.mutations[0]?.body).toMatchObject({ subscription: true })
    await waitFor(() =>
      expect(
        rowsOf(screen.getByRole('table', { name: 'Your providers' })).length
      ).toBe(2)
    )
    const [team, max] = rowsOf(
      screen.getByRole('table', { name: 'Your providers' })
    )
    expect(within(max!).queryByText('Subscription') !== null).toBe(true)
    expect(within(team!).queryByText('Subscription') === null).toBe(true)
  })

  test('editing loads the subscription flag and sends a change', async () => {
    const plan: Provider = { ...claude, subscription: true }
    const api = serve({
      providers: () => pageResponse([plan]),
      mutate: () => Response.json({ ...plan, subscription: false }),
    })
    renderPage(<Lend />)

    await table('Your providers')
    fireEvent.click(screen.getByRole('button', { name: 'Edit Claude Team' }))
    const dialog = await screen.findByRole('dialog')
    const checkbox = within(dialog).getByLabelText(
      'Subscription plan'
    ) as HTMLInputElement
    expect(checkbox.checked).toBe(true)

    fireEvent.click(checkbox)
    fireEvent.click(
      within(dialog).getByRole('button', { name: 'Save changes' })
    )

    await waitFor(() => expect(api.mutations).toHaveLength(1))
    expect(api.mutations[0]?.body).toMatchObject({ subscription: false })
  })

  test('editing without a new key leaves the credential out of the patch', async () => {
    const api = serve({ mutate: () => Response.json(claude) })
    renderPage(<Lend />)

    await table('Your providers')
    fireEvent.click(screen.getByRole('button', { name: 'Edit Claude Team' }))
    const dialog = await screen.findByRole('dialog')
    change(dialog, 'Name', 'Claude Max')
    fireEvent.click(
      within(dialog).getByRole('button', { name: 'Save changes' })
    )

    await waitFor(() => expect(api.mutations).toHaveLength(1))
    expect(api.mutations[0]).toMatchObject({
      method: 'PATCH',
      path: '/api/providers/p_claude',
      body: {
        display_name: 'Claude Max',
        models: ['claude-sonnet', 'claude-haiku'],
        visibility: 'friends',
        subscription: false,
      },
    })
  })

  test('delete asks for confirmation before revoking every share', async () => {
    const api = serve({ mutate: () => new Response(null, { status: 204 }) })
    renderPage(<Lend />)

    await table('Your providers')
    fireEvent.click(screen.getByRole('button', { name: 'Delete Claude Team' }))
    const dialog = await screen.findByRole('alertdialog')
    expect(dialog.textContent).toContain('Delete Claude Team?')
    expect(api.mutations).toHaveLength(0)

    const shareGets = api.countGets('/shares')
    fireEvent.click(
      within(dialog).getByRole('button', { name: 'Delete provider' })
    )
    await closed('alertdialog')
    expect(api.mutations[0]).toMatchObject({
      method: 'DELETE',
      path: '/api/providers/p_claude',
    })
    await waitFor(() => expect(api.countGets('/shares')).toBe(shareGets + 1))
  })

  test('deleting a provider that is already gone closes and says so', async () => {
    const api = serve({
      mutate: () =>
        Response.json(
          { error: { code: 'not_found', message: 'not found' } },
          { status: 404 }
        ),
    })
    renderPage(<Lend />)

    await table('Your providers')
    fireEvent.click(screen.getByRole('button', { name: 'Delete Claude Team' }))
    const dialog = await screen.findByRole('alertdialog')
    const shareGets = api.countGets('/shares')
    fireEvent.click(
      within(dialog).getByRole('button', { name: 'Delete provider' })
    )

    await closed('alertdialog')
    await screen.findByText('Claude Team was already removed.')
    await waitFor(() => expect(api.countGets('/shares')).toBe(shareGets + 1))
  })

  test('deleting the last provider leaves focus on the page content, not body', async () => {
    let providers = [claude]
    serve({
      providers: () => pageResponse(providers),
      mutate: () => {
        providers = []
        return new Response(null, { status: 204 })
      },
    })
    renderPage(<Lend />)

    await table('Your providers')
    const opener = screen.getByRole('button', { name: 'Delete Claude Team' })
    opener.focus()
    fireEvent.click(opener)
    const dialog = await screen.findByRole('alertdialog')
    fireEvent.click(
      within(dialog).getByRole('button', { name: 'Delete provider' })
    )
    await closed('alertdialog')
    await waitFor(() => expect(opener.isConnected).toBe(false))

    await waitFor(() =>
      expect(document.activeElement?.id ?? '').toBe('content')
    )
  })

  test('deleting a provider refreshes the requests the server declined with it', async () => {
    let deleted = false
    serve({
      providers: () => pageResponse(deleted ? [] : [claude]),
      incoming: () =>
        pageResponse([
          deleted ? { ...pendingRequest, status: 'declined' } : pendingRequest,
        ]),
      mutate: () => {
        deleted = true
        return new Response(null, { status: 204 })
      },
    })
    renderPage(<Lend />)

    const requests = await table('Requests for your providers')
    fireEvent.click(screen.getByRole('button', { name: 'Delete Claude Team' }))
    const dialog = await screen.findByRole('alertdialog')
    fireEvent.click(
      within(dialog).getByRole('button', { name: 'Delete provider' })
    )
    await closed('alertdialog')

    await waitFor(() => expect(requests.textContent).toContain('Declined'))
    expect(
      within(requests).queryByRole('button', {
        name: /^Accept request from Bob/,
      }) === null
    ).toBe(true)
  })
})

describe('Shares', () => {
  test('creates a share with exact money strings and an Idempotency-Key', async () => {
    const api = serve({
      mutate: () => Response.json(activeShare, { status: 201 }),
    })
    renderPage(<Lend />)

    await table('Your providers')
    fireEvent.click(screen.getByRole('button', { name: 'Share a provider' }))
    const dialog = await screen.findByRole('dialog')
    change(dialog, 'Provider', 'p_claude')
    change(dialog, 'Friend', 'u_bob')
    change(dialog, 'Approval', 'ask')
    change(dialog, 'Ends on', '2099-03-31')
    change(dialog, 'USD limit', '12.345678901')
    change(dialog, 'Request limit', '100')
    fireEvent.click(within(dialog).getByLabelText('claude-haiku'))
    const shareGets = api.countGets('/shares')
    fireEvent.click(within(dialog).getByRole('button', { name: 'Share' }))

    await closed('dialog')
    expect(api.mutations).toHaveLength(1)
    expect(api.mutations[0]?.path).toBe('/api/shares')
    expect(api.mutations[0]?.idempotencyKey).toMatch(/^[0-9a-f-]{36}$/)
    expect(api.mutations[0]?.body).toEqual({
      provider_id: 'p_claude',
      grantee: { type: 'user', id: 'u_bob' },
      approval_mode: 'ask',
      ends_at: new Date('2099-03-31T23:59:59.999').toISOString(),
      usd_limit: { amount: '12.345678901', currency: 'USD' },
      request_limit: 100,
      models: ['claude-sonnet'],
    })
    await screen.findByText('Claude Team shared.')
    await waitFor(() => expect(api.countGets('/shares')).toBe(shareGets + 1))
  })

  test('a retried share create reuses its Idempotency-Key', async () => {
    const keys: (string | null)[] = []
    serve({
      mutate: ({ idempotencyKey }) => {
        keys.push(idempotencyKey)
        return keys.length === 1
          ? Response.json(
              { error: { code: 'unavailable', message: 'Try later.' } },
              { status: 503 }
            )
          : Response.json(activeShare, { status: 201 })
      },
    })
    renderPage(<Lend />)

    await table('Your providers')
    fireEvent.click(screen.getByRole('button', { name: 'Share a provider' }))
    const dialog = await screen.findByRole('dialog')
    change(dialog, 'Share with', 'group')
    change(dialog, 'Provider', 'p_claude')
    change(dialog, 'Group', 'g_lab')
    const submit = within(dialog).getByRole('button', { name: 'Share' })
    fireEvent.click(submit)
    expect((await within(dialog).findByRole('alert')).textContent).toBe(
      'The server is busy. Try again in a few seconds.'
    )
    fireEvent.click(submit)

    await closed('dialog')
    expect(keys).toHaveLength(2)
    expect(keys[1]).toBe(keys[0] as string)
  })

  test('links a failed group list to the Group field', async () => {
    serve({ groups: () => new Response(null, { status: 500 }) })
    renderPage(<Lend />)

    await table('Your providers')
    fireEvent.click(screen.getByRole('button', { name: 'Share a provider' }))
    const dialog = await screen.findByRole('dialog')
    change(dialog, 'Share with', 'group')

    await within(dialog).findByText("Couldn't load your groups.")
    expect(describedText(within(dialog).getByLabelText('Group'))).toContain(
      "Couldn't load your groups."
    )
  })

  test('editing clears a removed cap with null and keeps the end date', async () => {
    const api = serve({
      shares: () => pageResponse([activeShare]),
      mutate: () => Response.json(activeShare),
    })
    renderPage(<Lend />)

    await table('Your shares')
    fireEvent.click(
      screen.getByRole('button', {
        name: 'Edit share of Claude Team for Bob',
      })
    )
    const dialog = await screen.findByRole('dialog')
    change(dialog, 'USD limit', '')
    change(dialog, 'Output tokens per request', '4096')
    fireEvent.click(
      within(dialog).getByRole('button', { name: 'Save changes' })
    )

    await waitFor(() => expect(api.mutations).toHaveLength(1))
    expect(api.mutations[0]).toEqual({
      method: 'PATCH',
      path: '/api/shares/s_1',
      body: {
        usd_limit: null,
        request_limit: null,
        max_output_tokens: 4096,
        models: ['claude-sonnet'],
        approval_mode: 'auto',
      },
      idempotencyKey: null,
    })
  })

  test('editing has no start date, never sends starts_at, and still checks the end against the stored start', async () => {
    const scheduled: Share = {
      ...activeShare,
      status: 'scheduled',
      terms: { ...activeShare.terms, starts_at: '2099-01-10T12:00:00Z' },
    }
    const api = serve({
      shares: () => pageResponse([scheduled]),
      mutate: () => Response.json(scheduled),
    })
    renderPage(<Lend />)

    await table('Your shares')
    fireEvent.click(
      screen.getByRole('button', {
        name: 'Edit share of Claude Team for Bob',
      })
    )
    const dialog = await screen.findByRole('dialog')
    expect(within(dialog).queryByLabelText('Starts on') === null).toBe(true)
    const save = within(dialog).getByRole('button', { name: 'Save changes' })

    change(dialog, 'Ends on', '2099-01-05')
    fireEvent.click(save)
    await within(dialog).findByText(
      'End date must be on or after the start date.'
    )
    expect(api.mutations.length).toBe(0)

    change(dialog, 'Ends on', '2099-02-28')
    fireEvent.click(save)
    await waitFor(() => expect(api.mutations.length).toBe(1))
    expect(api.mutations[0]?.method).toBe('PATCH')
    expect(Object.keys(api.mutations[0]?.body ?? {})).not.toContain('starts_at')
    expect((api.mutations[0]?.body as { ends_at?: string }).ends_at).toBe(
      new Date('2099-02-28T23:59:59.999').toISOString()
    )
  })

  test('pause runs at once and refetches; revoke asks first', async () => {
    const api = serve({
      shares: () => pageResponse([activeShare]),
      mutate: () => Response.json(activeShare),
    })
    renderPage(<Lend />)

    await table('Your shares')
    const shareGets = api.countGets('/shares')
    fireEvent.click(
      screen.getByRole('button', { name: 'Pause Claude Team for Bob' })
    )
    await screen.findByText('Paused Claude Team for Bob.')
    expect(api.mutations.map((mutation) => mutation.path)).toEqual([
      '/api/shares/s_1/pause',
    ])
    await waitFor(() => expect(api.countGets('/shares')).toBe(shareGets + 1))

    fireEvent.click(
      screen.getByRole('button', { name: 'Revoke Claude Team for Bob' })
    )
    let dialog = await screen.findByRole('alertdialog')
    expect(dialog.textContent).toContain("Revoke Bob's access to Claude Team?")
    fireEvent.click(within(dialog).getByRole('button', { name: 'Cancel' }))
    await closed('alertdialog')
    expect(api.mutations).toHaveLength(1)

    fireEvent.click(
      screen.getByRole('button', { name: 'Revoke Claude Team for Bob' })
    )
    dialog = await screen.findByRole('alertdialog')
    fireEvent.click(
      within(dialog).getByRole('button', { name: 'Revoke share' })
    )
    await closed('alertdialog')
    expect(api.mutations.map((mutation) => mutation.path)).toEqual([
      '/api/shares/s_1/pause',
      '/api/shares/s_1/revoke',
    ])
  })

  test('a rejected state change is reported and the share stays listed', async () => {
    serve({
      shares: () => pageResponse([{ ...activeShare, status: 'paused' }]),
      mutate: () =>
        Response.json(
          { error: { code: 'share_revoked', message: 'Share was revoked.' } },
          { status: 409 }
        ),
    })
    renderPage(<Lend />)

    await table('Your shares')
    expect(
      screen.queryByRole('button', { name: 'Pause Claude Team for Bob' }) ===
        null
    ).toBe(true)
    fireEvent.click(
      screen.getByRole('button', { name: 'Resume Claude Team for Bob' })
    )
    await screen.findByText('Share was revoked.')
  })

  test('a revoked share offers no actions', async () => {
    serve({
      shares: () => pageResponse([{ ...activeShare, status: 'revoked' }]),
    })
    renderPage(<Lend />)

    const [row] = rowsOf(await table('Your shares'))
    expect(row?.textContent).toContain('Revoked')
    expect(within(row as HTMLElement).queryAllByRole('button').length).toBe(0)
  })
})

describe('Incoming share requests', () => {
  const requestRow = async () => {
    const [row] = rowsOf(await table('Requests for your providers'))
    return row as HTMLElement
  }

  test('requests stay answerable when your providers cannot be listed', async () => {
    serve({
      providers: () =>
        Response.json(
          { error: { code: 'internal', message: 'Server is down.' } },
          { status: 500 }
        ),
      incoming: () => pageResponse([pendingRequest]),
    })
    renderPage(<Lend />)

    const requests = await table('Requests for your providers')
    expect(cell(requests, 'Provider').textContent).toBe('Name unavailable')
    within(requests).getByRole('button', {
      name: 'Accept request from Bob for your provider',
    })
  })

  test('accept shows the requested terms and posts accept', async () => {
    const api = serve({
      incoming: () => pageResponse([pendingRequest]),
      mutate: () => Response.json({ ...pendingRequest, status: 'accepted' }),
    })
    renderPage(<Lend />)

    const row = await requestRow()
    expect(row.textContent).not.toContain('for group')
    fireEvent.click(
      within(row).getByRole('button', {
        name: 'Accept request from Bob for Claude Team',
      })
    )
    const dialog = await screen.findByRole('alertdialog')
    expect(dialog.textContent).toContain(
      "Accept Bob's request for Claude Team?"
    )
    expect(dialog.textContent).toContain('$50.00')
    expect(dialog.textContent).not.toContain('whole group')
    const shareGets = api.countGets('/shares')
    fireEvent.click(
      within(dialog).getByRole('button', { name: 'Accept request' })
    )

    await closed('alertdialog')
    expect(api.mutations).toEqual([
      {
        method: 'POST',
        path: '/api/share-requests/r_1/accept',
        body: undefined,
        idempotencyKey: null,
      },
    ])
    await waitFor(() => expect(api.countGets('/shares')).toBe(shareGets + 1))
  })

  test('accepting a request already decided elsewhere refreshes the row', async () => {
    let decided = false
    serve({
      incoming: () =>
        pageResponse([
          decided ? { ...pendingRequest, status: 'declined' } : pendingRequest,
        ]),
      mutate: () => {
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
    renderPage(<Lend />)

    const row = await requestRow()
    fireEvent.click(
      within(row).getByRole('button', {
        name: 'Accept request from Bob for Claude Team',
      })
    )
    const dialog = await screen.findByRole('alertdialog')
    fireEvent.click(
      within(dialog).getByRole('button', { name: 'Accept request' })
    )
    await within(dialog).findByRole('alert')

    const requests = screen.getByRole('table', {
      name: 'Requests for your providers',
      hidden: true,
    })
    await waitFor(() => expect(requests.textContent).toContain('Declined'))
    expect(
      within(requests).queryByRole('button', {
        name: 'Accept request from Bob for Claude Team',
        hidden: true,
      }) === null
    ).toBe(true)
  })

  test('a group request says the whole group gets the share', async () => {
    serve({
      incoming: () =>
        pageResponse([
          { ...pendingRequest, group: { id: 'g_lab', name: 'Lab' } },
        ]),
    })
    renderPage(<Lend />)

    const row = await requestRow()
    expect(row.textContent).toContain('for group Lab')

    fireEvent.click(
      within(row).getByRole('button', {
        name: 'Accept request from Bob for Claude Team',
      })
    )
    const accept = await screen.findByRole('alertdialog')
    expect(accept.textContent).toContain(
      'The share goes to the whole group Lab: every member can use Claude Team, not only Bob.'
    )
    fireEvent.click(within(accept).getByRole('button', { name: 'Cancel' }))
    await closed('alertdialog')

    fireEvent.click(
      within(row).getByRole('button', {
        name: 'Counter request from Bob for Claude Team',
      })
    )
    const counter = await screen.findByRole('dialog')
    expect(counter.textContent).toContain(
      'The share then goes to the whole group Lab, and every member can use it.'
    )
  })

  test('decline confirms and posts decline with no body', async () => {
    const api = serve({
      incoming: () => pageResponse([pendingRequest]),
      mutate: () => Response.json({ ...pendingRequest, status: 'declined' }),
    })
    renderPage(<Lend />)

    fireEvent.click(
      within(await requestRow()).getByRole('button', {
        name: 'Decline request from Bob for Claude Team',
      })
    )
    const dialog = await screen.findByRole('alertdialog')
    fireEvent.click(
      within(dialog).getByRole('button', { name: 'Decline request' })
    )

    await closed('alertdialog')
    expect(api.mutations).toEqual([
      {
        method: 'POST',
        path: '/api/share-requests/r_1/decline',
        body: undefined,
        idempotencyKey: null,
      },
    ])
  })

  test('counter starts from the requested terms and posts the new ones', async () => {
    const api = serve({
      incoming: () => pageResponse([pendingRequest]),
      mutate: () => Response.json({ ...pendingRequest, status: 'countered' }),
    })
    renderPage(<Lend />)

    fireEvent.click(
      within(await requestRow()).getByRole('button', {
        name: 'Counter request from Bob for Claude Team',
      })
    )
    const dialog = await screen.findByRole('dialog')
    expect(
      (within(dialog).getByLabelText('USD limit') as HTMLInputElement).value
    ).toBe('50')
    change(dialog, 'USD limit', '0.5')
    fireEvent.click(within(dialog).getByLabelText('claude-haiku'))
    fireEvent.click(
      within(dialog).getByRole('button', { name: 'Send counter-offer' })
    )

    await closed('dialog')
    expect(api.mutations).toEqual([
      {
        method: 'POST',
        path: '/api/share-requests/r_1/counter',
        body: {
          ends_at: new Date('2099-02-28T23:59:59.999').toISOString(),
          usd_limit: { amount: '0.5', currency: 'USD' },
          models: ['claude-sonnet'],
        },
        idempotencyKey: null,
      },
    ])
  })

  test('only pending requests can be answered by the owner', async () => {
    serve({
      incoming: () =>
        pageResponse([{ ...pendingRequest, status: 'countered' }]),
    })
    renderPage(<Lend />)

    const row = await requestRow()
    expect(row.textContent).toContain('Counter-offer')
    expect(within(row).queryAllByRole('button').length).toBe(0)
  })

  // happy-dom has no layout. At 1280 px the three actions fit on one line only
  // beside a short limits header; the browser run checks the line itself.
  test('the request actions share one row beside a short Limits header', async () => {
    serve({ incoming: () => pageResponse([pendingRequest]) })
    renderPage(<Lend />)

    const requests = await table('Requests for your providers')
    const headers = [...requests.querySelectorAll('thead th')].map(
      (th) => th.textContent
    )
    expect(headers).toEqual([
      'From',
      'Provider',
      'Limits',
      'Period',
      'Message',
      'Status',
      'Received',
      'Actions',
    ])
    const [row] = rowsOf(requests)
    const buttons = ['Accept', 'Counter', 'Decline'].map((label) =>
      within(row as HTMLElement).getByRole('button', {
        name: new RegExp(`^${label} `),
      })
    )
    const box = buttons[0]?.parentElement
    expect(buttons.every((button) => button.parentElement === box)).toBe(true)
  })
})

describe('long names wrap instead of being cut', () => {
  test.each([
    ['Your providers', 'Provider', 'Claude Team'],
    ['Your providers', 'Models', 'claude-sonnet'],
    ['Your shares', 'Provider', 'Claude Team'],
    ['Your shares', 'Shared with', 'Bob'],
    ['Requests for your providers', 'From', 'Bob'],
    ['Requests for your providers', 'From', 'Lab'],
    ['Requests for your providers', 'Provider', 'Claude Team'],
  ])('%s › %s: %s', async (caption, column, text) => {
    serve({
      shares: () => pageResponse([activeShare]),
      incoming: () =>
        pageResponse([
          { ...pendingRequest, group: { id: 'g_lab', name: 'Lab' } },
        ]),
    })
    renderPage(<Lend />)

    const found = await table(caption)
    await waitFor(() => expect(wrapsText(cell(found, column), text)).toBe(true))
  })
})
