import { mockFetch } from '@/test/fetch-mock'
import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import {
  act,
  fireEvent,
  render,
  screen,
  waitFor,
  within,
} from '@testing-library/react'
import type { components } from '@token-splitwise/sdk'
import { afterEach, describe, expect, mock, test } from 'bun:test'
import { SidebarProvider } from '@/components/ui/sidebar'
import { Toaster } from '@/components/ui/sonner'
import { ThemeProvider } from '@/components/theme-provider'
import { ApiKeysSection } from './components/api-keys-section'
import { FriendRequests } from './components/friend-requests'
import { FriendsList } from './components/friends-list'
import { GroupsSection } from './components/groups-section'
import { Settings } from './index'

type Schemas = components['schemas']
type Handler = (request: Request) => Response | Promise<Response>
type Call = { method: string; path: string; search: string; body: unknown }

const ME: Schemas['User'] = {
  id: 'u_me',
  handle: 'me',
  display_name: 'Mia',
  created_at: '2026-01-15T00:00:00Z',
}
const ANA = { id: 'u_ana', handle: 'ana', display_name: 'Ana' }
const BOB = { id: 'u_bob', handle: 'bob', display_name: 'Bob' }
const ME_REF = { id: ME.id, handle: ME.handle, display_name: ME.display_name }

const KEY: Schemas['ApiKey'] = {
  id: 'k_1',
  name: 'Laptop',
  prefix: 'tsk_ab12',
  created_at: '2026-02-01T00:00:00Z',
  last_used_at: null,
}
const SECRET = 'tsk_ab12_super_secret_value_0001'

const GROUP: Schemas['Group'] = {
  id: 'g_1',
  name: 'GPU pool',
  member_count: 2,
  my_role: 'owner',
  created_at: '2026-03-01T00:00:00Z',
}
const MEMBERS: Schemas['GroupMember'][] = [
  { user: ME_REF, role: 'owner', joined_at: GROUP.created_at },
  { user: BOB, role: 'member', joined_at: GROUP.created_at },
]

const page = <T,>(items: T[], next_cursor: string | null = null) => ({
  items,
  next_cursor,
})
const apiError = (status: number, message: string) =>
  Response.json({ error: { code: `e_${status}`, message } }, { status })
const noContent = () => new Response(null, { status: 204 })

let calls: Call[] = []

function serve(routes: Record<string, Handler>) {
  calls = []
  mockFetch(async (request) => {
    const url = new URL(request.url)
    const body = request.body ? await request.clone().json() : undefined
    calls.push({
      method: request.method,
      path: url.pathname,
      search: url.search,
      body,
    })
    const route = routes[`${request.method} ${url.pathname}`]
    if (!route)
      throw new Error(`No route for ${request.method} ${url.pathname}`)
    return route(request)
  })
}

const callsTo = (method: string, path: string) =>
  calls.filter((call) => call.method === method && call.path === path)

function renderWithProviders(ui: React.ReactNode) {
  const queryClient = new QueryClient({
    defaultOptions: { queries: { retry: false }, mutations: { retry: false } },
  })
  render(
    <QueryClientProvider client={queryClient}>
      <ThemeProvider>
        <SidebarProvider>{ui}</SidebarProvider>
        <Toaster />
      </ThemeProvider>
    </QueryClientProvider>
  )
  return queryClient
}

const click = (element: HTMLElement) =>
  act(async () => {
    fireEvent.click(element)
  })

const type = (element: HTMLElement, value: string) =>
  fireEvent.change(element, { target: { value } })

afterEach(() => {
  Reflect.deleteProperty(navigator, 'clipboard')
})

describe('Settings page', () => {
  test('shows the profile from /me and switches to another tab', async () => {
    serve({
      'GET /api/me': () => Response.json(ME),
      'GET /api/me/api-keys': () => Response.json(page([KEY])),
    })
    renderWithProviders(<Settings />)

    expect(await screen.findByText('@me')).toBeDefined()
    expect(screen.getByText('Mia')).toBeDefined()
    expect(screen.getByRole('button', { name: /switch to/i })).toBeDefined()

    fireEvent.mouseDown(screen.getByRole('tab', { name: 'API keys' }), {
      button: 0,
    })
    expect(await screen.findByText('Laptop')).toBeDefined()
  })

  test('profile error offers a retry that refetches', async () => {
    let fail = true
    serve({
      'GET /api/me': () =>
        fail ? apiError(500, 'Server unavailable.') : Response.json(ME),
    })
    renderWithProviders(<Settings />)

    const alert = await screen.findByRole('alert')
    expect(alert.textContent).toContain("Couldn't load your profile.")
    fail = false
    await click(within(alert).getByRole('button', { name: 'Try again' }))
    expect(await screen.findByText('@me')).toBeDefined()
  })
})

describe('API keys', () => {
  test('shows a loading status, then the empty state', async () => {
    let release!: () => void
    const ready = new Promise<void>((resolve) => (release = resolve))
    serve({
      'GET /api/me/api-keys': async () => {
        await ready
        return Response.json(page([]))
      },
    })
    renderWithProviders(<ApiKeysSection />)

    expect(screen.getByRole('status').textContent).toBe('Loading API keys…')
    release()
    expect(await screen.findByText('No API keys yet')).toBeDefined()
    expect(callsTo('GET', '/api/me/api-keys')[0]?.search).toBe('?limit=50')
  })

  test('shows an error with retry, and loads the next page by cursor', async () => {
    let fail = true
    serve({
      'GET /api/me/api-keys': (request) => {
        if (fail) return apiError(500, 'Server unavailable.')
        const cursor = new URL(request.url).searchParams.get('cursor')
        return cursor === 'c2'
          ? Response.json(page([{ ...KEY, id: 'k_2', name: 'Desktop' }]))
          : Response.json(page([KEY], 'c2'))
      },
    })
    renderWithProviders(<ApiKeysSection />)

    const alert = await screen.findByRole('alert')
    expect(alert.textContent).toContain('Server unavailable.')
    fail = false
    await click(within(alert).getByRole('button', { name: 'Try again' }))

    await click(await screen.findByRole('button', { name: 'Load more' }))
    expect(await screen.findByText('Desktop')).toBeDefined()
    expect(screen.getByText('Laptop')).toBeDefined()
    expect(screen.queryByRole('button', { name: 'Load more' })).toBeNull()
  })

  test('create shows the plaintext once and drops it on close', async () => {
    const writeText = mock(async (_text: string) => {})
    Object.defineProperty(navigator, 'clipboard', {
      value: { writeText },
      configurable: true,
    })
    let keys: Schemas['ApiKey'][] = []
    serve({
      'GET /api/me/api-keys': () => Response.json(page(keys)),
      'POST /api/me/api-keys': () => {
        keys = [{ ...KEY, name: 'Work laptop' }]
        return Response.json(
          { ...KEY, name: 'Work laptop', secret: SECRET },
          { status: 201 }
        )
      },
    })
    const queryClient = renderWithProviders(<ApiKeysSection />)
    await screen.findByText('No API keys yet')

    await click(screen.getByRole('button', { name: 'Create key' }))
    const dialog = screen.getByRole('dialog', { name: 'Create API key' })
    await click(within(dialog).getByRole('button', { name: 'Create key' }))
    expect(within(dialog).getByText('Name is required.')).toBeDefined()
    expect(callsTo('POST', '/api/me/api-keys')).toHaveLength(0)

    type(within(dialog).getByLabelText('Name'), '  Work laptop ')
    await click(within(dialog).getByRole('button', { name: 'Create key' }))

    const reveal = await screen.findByRole('dialog', {
      name: 'Copy your API key',
    })
    expect(callsTo('POST', '/api/me/api-keys')[0]?.body).toEqual({
      name: 'Work laptop',
    })
    expect(within(reveal).getByText(/won't see this key again/)).toBeDefined()
    expect(
      (within(reveal).getByLabelText('API key') as HTMLInputElement).value
    ).toBe(SECRET)
    expect(
      JSON.stringify(
        queryClient
          .getQueryCache()
          .getAll()
          .map((q) => q.state)
      )
    ).not.toContain(SECRET)

    await click(within(reveal).getByRole('button', { name: 'Copy API key' }))
    expect(writeText).toHaveBeenCalledWith(SECRET)

    await click(within(reveal).getByRole('button', { name: 'Done' }))
    await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull())
    expect(document.body.innerHTML).not.toContain(SECRET)
    await waitFor(() =>
      expect(queryClient.getMutationCache().getAll()).toHaveLength(0)
    )
    expect(await screen.findByText('Work laptop')).toBeDefined()

    await click(screen.getByRole('button', { name: 'Create key' }))
    expect(screen.getByRole('dialog', { name: 'Create API key' })).toBeDefined()
    expect(document.body.innerHTML).not.toContain(SECRET)
  })

  test('says so when the clipboard is unavailable', async () => {
    Object.defineProperty(navigator, 'clipboard', {
      value: { writeText: async () => Promise.reject(new Error('denied')) },
      configurable: true,
    })
    serve({
      'GET /api/me/api-keys': () => Response.json(page([])),
      'POST /api/me/api-keys': () =>
        Response.json({ ...KEY, secret: SECRET }, { status: 201 }),
    })
    renderWithProviders(<ApiKeysSection />)
    await screen.findByText('No API keys yet')

    await click(screen.getByRole('button', { name: 'Create key' }))
    type(screen.getByLabelText('Name'), 'Laptop')
    await click(
      within(screen.getByRole('dialog')).getByRole('button', {
        name: 'Create key',
      })
    )
    await click(await screen.findByRole('button', { name: 'Copy API key' }))
    expect(await screen.findByText(/copy it manually/)).toBeDefined()
  })

  test('revoke asks first, then deletes the key and refreshes', async () => {
    let keys = [KEY]
    serve({
      'GET /api/me/api-keys': () => Response.json(page(keys)),
      'DELETE /api/me/api-keys/k_1': () => {
        keys = []
        return noContent()
      },
    })
    renderWithProviders(<ApiKeysSection />)

    await click(await screen.findByRole('button', { name: 'Revoke Laptop' }))
    let confirm = screen.getByRole('alertdialog', { name: 'Revoke API key?' })
    expect(confirm.textContent).toContain('"Laptop" (tsk_ab12…)')
    await click(within(confirm).getByRole('button', { name: 'Cancel' }))
    expect(callsTo('DELETE', '/api/me/api-keys/k_1')).toHaveLength(0)

    await click(screen.getByRole('button', { name: 'Revoke Laptop' }))
    confirm = screen.getByRole('alertdialog', { name: 'Revoke API key?' })
    await click(within(confirm).getByRole('button', { name: 'Revoke' }))

    expect(callsTo('DELETE', '/api/me/api-keys/k_1')).toHaveLength(1)
    expect(await screen.findByText('No API keys yet')).toBeDefined()
  })
})

describe('Friends', () => {
  const REQUEST_FROM_ANA: Schemas['FriendRequest'] = {
    id: 'r_1',
    from: ANA,
    to: ME_REF,
    status: 'pending',
    created_at: '2026-04-01T00:00:00Z',
  }
  const REQUEST_FROM_BOB = { ...REQUEST_FROM_ANA, id: 'r_2', from: BOB }

  function serveRequests(overrides: Record<string, Handler> = {}) {
    serve({
      'GET /api/friend-requests': (request) =>
        new URL(request.url).searchParams.get('direction') === 'incoming'
          ? Response.json(page([REQUEST_FROM_ANA, REQUEST_FROM_BOB]))
          : Response.json(page([])),
      'GET /api/friends': () => Response.json(page([])),
      ...overrides,
    })
  }

  test('lists incoming and outgoing requests by direction', async () => {
    serveRequests()
    renderWithProviders(<FriendRequests />)

    expect(await screen.findByText('Ana')).toBeDefined()
    expect(await screen.findByText('No sent requests')).toBeDefined()
    const searches = callsTo('GET', '/api/friend-requests').map(
      (call) => call.search
    )
    expect(searches.sort()).toEqual([
      '?direction=incoming&limit=50',
      '?direction=outgoing&limit=50',
    ])
  })

  test('sends a request by handle after validating it', async () => {
    serveRequests({
      'POST /api/friend-requests': () =>
        Response.json(
          { ...REQUEST_FROM_ANA, from: ME_REF, to: ANA },
          { status: 201 }
        ),
    })
    renderWithProviders(<FriendRequests />)
    const handle = await screen.findByLabelText("Friend's handle")

    type(handle, 'Ana!')
    await click(screen.getByRole('button', { name: 'Send request' }))
    expect(screen.getByText(/3 to 32 lowercase letters/)).toBeDefined()
    expect(callsTo('POST', '/api/friend-requests')).toHaveLength(0)

    type(handle, ' ana ')
    await click(screen.getByRole('button', { name: 'Send request' }))
    expect(callsTo('POST', '/api/friend-requests')[0]?.body).toEqual({
      handle: 'ana',
    })
    expect(
      await screen.findByText('Friend request sent to @ana.')
    ).toBeDefined()
    expect((handle as HTMLInputElement).value).toBe('')
  })

  test('explains an unknown handle on the field', async () => {
    serveRequests({
      'POST /api/friend-requests': () => apiError(404, 'Not found.'),
    })
    renderWithProviders(<FriendRequests />)

    type(await screen.findByLabelText("Friend's handle"), 'ghost')
    await click(screen.getByRole('button', { name: 'Send request' }))
    expect(
      await screen.findByText('No user has the handle @ghost.')
    ).toBeDefined()
  })

  test('accept and decline post the decision with no body', async () => {
    serveRequests({
      'POST /api/friend-requests/r_1/accept': () =>
        Response.json({ ...REQUEST_FROM_ANA, status: 'accepted' }),
      'POST /api/friend-requests/r_2/decline': () =>
        Response.json({ ...REQUEST_FROM_BOB, status: 'declined' }),
    })
    renderWithProviders(<FriendRequests />)

    await click(
      await screen.findByRole('button', { name: "Accept Ana's request" })
    )
    await click(screen.getByRole('button', { name: "Decline Bob's request" }))

    expect(callsTo('POST', '/api/friend-requests/r_1/accept')).toEqual([
      expect.objectContaining({ body: undefined }),
    ])
    expect(callsTo('POST', '/api/friend-requests/r_2/decline')).toEqual([
      expect.objectContaining({ body: undefined }),
    ])
    expect(
      await screen.findByText('You and Ana are now friends.')
    ).toBeDefined()
    await waitFor(() =>
      expect(
        callsTo('GET', '/api/friend-requests').length
      ).toBeGreaterThanOrEqual(4)
    )
  })

  test('removing a friend confirms, deletes, and refreshes every page', async () => {
    let friends: Schemas['Friend'][] = [
      {
        user: ANA,
        since: '2026-04-02T00:00:00Z',
        net: { amount: '-1.5', currency: 'USD' },
      },
    ]
    serve({
      'GET /api/friends': () => Response.json(page(friends)),
      'DELETE /api/friends/u_ana': () => {
        friends = []
        return noContent()
      },
      'GET /api/me/api-keys': () => Response.json(page([KEY])),
    })
    renderWithProviders(
      <>
        <FriendsList />
        <ApiKeysSection />
      </>
    )

    expect(await screen.findByText('-$1.50')).toBeDefined()
    await screen.findByText('Laptop')
    const unrelatedFetches = callsTo('GET', '/api/me/api-keys').length
    await click(screen.getByRole('button', { name: 'Remove Ana' }))
    const confirm = screen.getByRole('alertdialog', { name: 'Remove Ana?' })
    await click(within(confirm).getByRole('button', { name: 'Remove friend' }))

    expect(callsTo('DELETE', '/api/friends/u_ana')).toHaveLength(1)
    expect(await screen.findByText('No friends yet')).toBeDefined()
    await waitFor(() =>
      expect(callsTo('GET', '/api/me/api-keys').length).toBeGreaterThan(
        unrelatedFetches
      )
    )
  })
})

describe('Groups', () => {
  function serveGroup(
    group: Schemas['Group'],
    overrides: Record<string, Handler> = {}
  ) {
    let members = [...MEMBERS]
    serve({
      'GET /api/me': () => Response.json(ME),
      'GET /api/groups': () => Response.json(page([group])),
      [`GET /api/groups/${group.id}`]: () => Response.json(group),
      [`GET /api/groups/${group.id}/members`]: () =>
        Response.json(page(members)),
      'GET /api/friends': () =>
        Response.json(
          page(
            [ANA, BOB].map((user) => ({
              user,
              since: GROUP.created_at,
              net: { amount: '0', currency: 'USD' },
            }))
          )
        ),
      [`POST /api/groups/${group.id}/members`]: () => {
        members = [...members, { user: ANA, role: 'member', joined_at: '' }]
        return Response.json(members.at(-1), { status: 201 })
      },
      [`DELETE /api/groups/${group.id}/members/u_bob`]: () => {
        members = members.filter((member) => member.user.id !== 'u_bob')
        return noContent()
      },
      ...overrides,
    })
  }

  async function openGroup(name: string) {
    await click(await screen.findByRole('button', { name: `Open ${name}` }))
    await screen.findByRole('heading', { name })
  }

  test('creates a group with a validated body and opens it', async () => {
    const created = {
      ...GROUP,
      id: 'g_new',
      name: 'Night owls',
      member_count: 1,
    }
    serve({
      'GET /api/me': () => Response.json(ME),
      'GET /api/groups': () => Response.json(page([])),
      'POST /api/groups': () => Response.json(created, { status: 201 }),
      'GET /api/groups/g_new': () => Response.json(created),
      'GET /api/groups/g_new/members': () => Response.json(page([MEMBERS[0]])),
      'GET /api/friends': () => Response.json(page([])),
    })
    renderWithProviders(<GroupsSection />)
    await screen.findByText('No groups yet')

    await click(screen.getByRole('button', { name: 'Create group' }))
    const dialog = screen.getByRole('dialog', { name: 'Create group' })
    await click(within(dialog).getByRole('button', { name: 'Create group' }))
    expect(within(dialog).getByText('Name is required.')).toBeDefined()

    type(within(dialog).getByLabelText('Name'), ' Night owls ')
    await click(within(dialog).getByRole('button', { name: 'Create group' }))

    expect(callsTo('POST', '/api/groups')[0]?.body).toEqual({
      name: 'Night owls',
    })
    expect(
      await screen.findByRole('heading', { name: 'Night owls' })
    ).toBeDefined()
  })

  test('an owner adds a friend and removes a member', async () => {
    serveGroup(GROUP)
    renderWithProviders(<GroupsSection />)
    await openGroup('GPU pool')

    const select = await screen.findByLabelText('Friend to add')
    await waitFor(() =>
      expect(
        within(select).queryByRole('option', { name: /Ana/ })
      ).not.toBeNull()
    )
    expect(within(select).queryByRole('option', { name: /Bob/ })).toBeNull()
    type(select, ANA.id)
    await click(screen.getByRole('button', { name: 'Add member' }))
    expect(callsTo('POST', '/api/groups/g_1/members')[0]?.body).toEqual({
      user_id: 'u_ana',
    })

    await click(await screen.findByRole('button', { name: 'Remove Bob' }))
    const confirm = screen.getByRole('alertdialog', { name: 'Remove Bob?' })
    await click(within(confirm).getByRole('button', { name: 'Remove member' }))
    expect(callsTo('DELETE', '/api/groups/g_1/members/u_bob')).toHaveLength(1)
    await waitFor(() =>
      expect(screen.queryByRole('button', { name: 'Remove Bob' })).toBeNull()
    )
  })

  test('an owner edits the group with PATCH', async () => {
    serveGroup(GROUP, {
      'PATCH /api/groups/g_1': () =>
        Response.json({ ...GROUP, name: 'GPU pool 2' }),
    })
    renderWithProviders(<GroupsSection />)
    await openGroup('GPU pool')

    await click(screen.getByRole('button', { name: 'Edit group' }))
    const dialog = screen.getByRole('dialog', { name: 'Edit group' })
    type(within(dialog).getByLabelText('Name'), 'GPU pool 2')
    await click(within(dialog).getByRole('button', { name: 'Save changes' }))

    expect(callsTo('PATCH', '/api/groups/g_1')[0]?.body).toEqual({
      name: 'GPU pool 2',
      description: '',
    })
  })

  test('a plain member can only leave, which returns to the list', async () => {
    serveGroup(
      { ...GROUP, my_role: 'member' },
      { 'DELETE /api/groups/g_1/members/u_me': noContent }
    )
    renderWithProviders(<GroupsSection />)
    await openGroup('GPU pool')

    const leave = await screen.findByRole('button', { name: 'Leave GPU pool' })
    expect(screen.queryByRole('button', { name: 'Edit group' })).toBeNull()
    expect(screen.queryByLabelText('Friend to add')).toBeNull()
    expect(screen.queryByRole('button', { name: 'Remove Bob' })).toBeNull()

    await click(leave)
    const confirm = screen.getByRole('alertdialog', { name: 'Leave GPU pool?' })
    await click(within(confirm).getByRole('button', { name: 'Leave group' }))
    expect(callsTo('DELETE', '/api/groups/g_1/members/u_me')).toHaveLength(1)
    expect(
      await screen.findByRole('button', { name: 'Open GPU pool' })
    ).toBeDefined()
  })

  test('a 403 on add reports it and refetches the role', async () => {
    serveGroup(GROUP, {
      'POST /api/groups/g_1/members': () =>
        apiError(403, 'Only owners and admins can add members.'),
    })
    renderWithProviders(<GroupsSection />)
    await openGroup('GPU pool')

    const select = await screen.findByLabelText('Friend to add')
    await waitFor(() =>
      expect(
        within(select).queryByRole('option', { name: /Ana/ })
      ).not.toBeNull()
    )
    const before = callsTo('GET', '/api/groups/g_1').length
    type(select, ANA.id)
    await click(screen.getByRole('button', { name: 'Add member' }))

    expect(
      await screen.findByText("You don't have permission to do that.")
    ).toBeDefined()
    await waitFor(() =>
      expect(callsTo('GET', '/api/groups/g_1').length).toBeGreaterThan(before)
    )
  })
})
