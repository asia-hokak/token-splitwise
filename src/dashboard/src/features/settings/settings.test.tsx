import { useState } from 'react'
import { describedText } from '@/test/aria'
import { type Handler, serveRoutes } from '@/test/fetch-mock'
import { page } from '@/test/page'
import { renderPage } from '@/test/render'
import { wraps, wrapsText } from '@/test/wrap'
import type { QueryClient } from '@tanstack/react-query'
import { act, fireEvent, screen, waitFor, within } from '@testing-library/react'
import type { components } from '@token-splitwise/sdk'
import { afterEach, describe, expect, mock, spyOn, test } from 'bun:test'
import { ApiKeysSection } from './components/api-keys-section'
import { ConnectOpenCodeCard } from './components/connect-opencode-card'
import { FriendRequests } from './components/friend-requests'
import { FriendsList } from './components/friends-list'
import { GroupsSection } from './components/groups-section'
import { SecurityCard } from './components/security-card'
import { Settings } from './index'
import { validateSettingsSearch } from './search'

type Schemas = components['schemas']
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

const apiError = (status: number, message: string) =>
  Response.json({ error: { code: `e_${status}`, message } }, { status })
const noContent = () => new Response(null, { status: 204 })

let calls: Call[] = []

function serve(routes: Record<string, Handler>) {
  calls = []
  serveRoutes(routes, async (request) => {
    const url = new URL(request.url)
    const body = request.body ? await request.clone().json() : undefined
    calls.push({
      method: request.method,
      path: url.pathname,
      search: url.search,
      body,
    })
  })
}

const callsTo = (method: string, path: string) =>
  calls.filter((call) => call.method === method && call.path === path)

const BORROW_KEY = ['borrow', { groupId: null }]

// An unobserved cache entry is marked invalidated without being refetched.
function seedBorrow(queryClient: QueryClient) {
  queryClient.setQueryData(BORROW_KEY, { pages: [], pageParams: [] })
  return () => queryClient.getQueryState(BORROW_KEY)?.isInvalidated === true
}

const click = (element: HTMLElement) =>
  act(async () => {
    fireEvent.click(element)
  })

const type = (element: HTMLElement, value: string) =>
  fireEvent.change(element, { target: { value } })

async function chooseRowAction(row: string, action: string) {
  const trigger = await screen.findByRole('button', {
    name: `More actions for ${row}`,
  })
  fireEvent.keyDown(trigger, { key: 'Enter' })
  await click(await screen.findByRole('menuitem', { name: action }))
  return trigger
}

afterEach(() => {
  Reflect.deleteProperty(navigator, 'clipboard')
})

describe('Settings page', () => {
  test('shows the profile from /me and switches to another tab', async () => {
    serve({
      'GET /api/me': () => Response.json(ME),
      'GET /api/me/api-keys': () => Response.json(page([KEY])),
    })
    renderPage(<Settings />)

    await screen.findByText('@me')
    screen.getByText('Mia')

    fireEvent.mouseDown(screen.getByRole('tab', { name: 'API keys' }), {
      button: 0,
    })
    await screen.findByText('Laptop')
  })

  test('follows the tab search param when it changes on the same page', async () => {
    serve({
      'GET /api/me': () => Response.json(ME),
      'GET /api/me/api-keys': () => Response.json(page([KEY])),
    })
    let navigate = (_tab: 'api-keys') => {}
    function Route() {
      const [tab, setTab] = useState<'profile' | 'api-keys'>('profile')
      navigate = setTab
      return <Settings tab={tab} />
    }
    renderPage(<Route />)
    await screen.findByText('@me')
    act(() => navigate('api-keys'))
    await screen.findByText('Laptop')
    const selected = screen.getByRole('tab', { selected: true })
    expect(selected.textContent).toBe('API keys')
  })

  test('the tab search param picks a known tab and ignores anything else', () => {
    expect(validateSettingsSearch({ tab: 'api-keys' })).toEqual({
      tab: 'api-keys',
    })
    expect(validateSettingsSearch({ tab: 'billing' })).toEqual({})
    expect(validateSettingsSearch({})).toEqual({})
  })

  test('profile error offers a retry that refetches', async () => {
    let fail = true
    serve({
      'GET /api/me': () =>
        fail ? apiError(500, 'Server unavailable.') : Response.json(ME),
    })
    renderPage(<Settings />)

    const alert = await screen.findByRole('alert')
    expect(alert.textContent).toContain("Couldn't load your profile.")
    fail = false
    await click(within(alert).getByRole('button', { name: 'Try again' }))
    await screen.findByText('@me')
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
    renderPage(<ApiKeysSection />)

    expect(screen.getByRole('status').textContent).toBe('Loading API keys…')
    release()
    await screen.findByText('No API keys yet')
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
    renderPage(<ApiKeysSection />)

    const alert = await screen.findByRole('alert')
    expect(alert.textContent).toContain(
      'The server hit a problem. Try again in a moment.'
    )
    fail = false
    await click(within(alert).getByRole('button', { name: 'Try again' }))

    await click(await screen.findByRole('button', { name: 'Load more' }))
    await screen.findByText('Desktop')
    screen.getByText('Laptop')
    expect(screen.queryByRole('button', { name: 'Load more' }) === null).toBe(
      true
    )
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
    const queryClient = renderPage(<ApiKeysSection />).queryClient
    await screen.findByText('No API keys yet')

    await click(screen.getByRole('button', { name: 'Create key' }))
    const dialog = await screen.findByRole('dialog', { name: 'Create API key' })
    await click(within(dialog).getByRole('button', { name: 'Create key' }))
    within(dialog).getByText('Name is required.')
    expect(callsTo('POST', '/api/me/api-keys')).toHaveLength(0)

    type(within(dialog).getByLabelText('Name'), '  Work laptop ')
    await click(within(dialog).getByRole('button', { name: 'Create key' }))

    const reveal = await screen.findByRole('dialog', {
      name: 'Copy your API key',
    })
    expect(callsTo('POST', '/api/me/api-keys')[0]?.body).toEqual({
      name: 'Work laptop',
    })
    within(reveal).getByText(/won't see this key again/)
    expect(
      document.activeElement ===
        within(reveal).getByRole('button', { name: 'Copy API key' })
    ).toBe(true)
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
    await waitFor(() =>
      expect(screen.queryByRole('dialog') === null).toBe(true)
    )
    expect(document.body.innerHTML).not.toContain(SECRET)
    await waitFor(() =>
      expect(queryClient.getMutationCache().getAll()).toHaveLength(0)
    )
    await screen.findByText('Work laptop')

    await click(screen.getByRole('button', { name: 'Create key' }))
    await screen.findByRole('dialog', { name: 'Create API key' })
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
    renderPage(<ApiKeysSection />)
    await screen.findByText('No API keys yet')

    await click(screen.getByRole('button', { name: 'Create key' }))
    type(screen.getByLabelText('Name'), 'Laptop')
    await click(
      within(screen.getByRole('dialog')).getByRole('button', {
        name: 'Create key',
      })
    )
    await click(await screen.findByRole('button', { name: 'Copy API key' }))
    await screen.findByText(/copy it manually/)
  })

  test('Escape does not dismiss the one-time key before Done', async () => {
    serve({
      'GET /api/me/api-keys': () => Response.json(page([])),
      'POST /api/me/api-keys': () =>
        Response.json({ ...KEY, secret: SECRET }, { status: 201 }),
    })
    renderPage(<ApiKeysSection />)
    await screen.findByText('No API keys yet')

    await click(screen.getByRole('button', { name: 'Create key' }))
    const dialog = await screen.findByRole('dialog', { name: 'Create API key' })
    type(within(dialog).getByLabelText('Name'), 'Laptop')
    await click(within(dialog).getByRole('button', { name: 'Create key' }))
    const reveal = await screen.findByRole('dialog', {
      name: 'Copy your API key',
    })

    fireEvent.keyDown(reveal, { key: 'Escape' })

    await new Promise((resolve) => setTimeout(resolve, 50))
    expect(
      screen.queryByRole('dialog', { name: 'Copy your API key' }) !== null
    ).toBe(true)
    expect(
      (screen.getByLabelText('API key') as HTMLInputElement).value === SECRET
    ).toBe(true)
  })

  test('explains the 25-key limit from the conflict code', async () => {
    serve({
      'GET /api/me/api-keys': () => Response.json(page([KEY])),
      'POST /api/me/api-keys': () =>
        Response.json(
          { error: { code: 'conflict', message: 'api key limit reached' } },
          { status: 409 }
        ),
    })
    renderPage(<ApiKeysSection />)
    await screen.findByText('Laptop')

    await click(screen.getByRole('button', { name: 'Create key' }))
    const dialog = await screen.findByRole('dialog', { name: 'Create API key' })
    type(within(dialog).getByLabelText('Name'), 'Spare')
    await click(within(dialog).getByRole('button', { name: 'Create key' }))

    await screen.findByText(
      'You can have at most 25 API keys. Revoke one to create another.'
    )
    expect(screen.queryByText('api key limit reached') === null).toBe(true)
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
    renderPage(<ApiKeysSection />)

    const trigger = await chooseRowAction('Laptop', 'Revoke')
    let confirm = await screen.findByRole('alertdialog', {
      name: 'Revoke API key?',
    })
    expect(confirm.textContent).toContain('"Laptop" (tsk_ab12…)')
    await click(within(confirm).getByRole('button', { name: 'Cancel' }))
    expect(callsTo('DELETE', '/api/me/api-keys/k_1')).toHaveLength(0)
    await waitFor(() => expect(document.activeElement === trigger).toBe(true))

    await chooseRowAction('Laptop', 'Revoke')
    confirm = await screen.findByRole('alertdialog', {
      name: 'Revoke API key?',
    })
    await click(within(confirm).getByRole('button', { name: 'Revoke' }))

    expect(callsTo('DELETE', '/api/me/api-keys/k_1')).toHaveLength(1)
    await screen.findByText('No API keys yet')
  })

  test('revoking a key that is already gone closes and says so', async () => {
    let keys = [KEY]
    serve({
      'GET /api/me/api-keys': () => Response.json(page(keys)),
      'DELETE /api/me/api-keys/k_1': () => {
        keys = []
        return apiError(404, 'not found')
      },
    })
    renderPage(<ApiKeysSection />)

    await chooseRowAction('Laptop', 'Revoke')
    const confirm = await screen.findByRole('alertdialog', {
      name: 'Revoke API key?',
    })
    await click(within(confirm).getByRole('button', { name: 'Revoke' }))

    await screen.findByText('API key "Laptop" was already removed.')
    expect(screen.queryByRole('alertdialog') === null).toBe(true)
    await screen.findByText('No API keys yet')
  })

  test('a failed revoke shows its error without waiting for the refresh', async () => {
    serve({
      'GET /api/me/api-keys': () =>
        callsTo('GET', '/api/me/api-keys').length === 1
          ? Response.json(page([KEY]))
          : new Promise<Response>(() => {}),
      'DELETE /api/me/api-keys/k_1': () => {
        throw new TypeError('Failed to fetch')
      },
    })
    renderPage(<ApiKeysSection />)

    await chooseRowAction('Laptop', 'Revoke')
    const confirm = await screen.findByRole('alertdialog', {
      name: 'Revoke API key?',
    })
    await click(within(confirm).getByRole('button', { name: 'Revoke' }))

    await within(confirm).findByText(
      "Can't reach the server. Check your connection and try again."
    )
    expect(callsTo('GET', '/api/me/api-keys')).toHaveLength(2)
  })

  test('a revoke closes only once the list has refreshed', async () => {
    let release = () => {}
    const refreshed = new Promise<void>((resolve) => {
      release = resolve
    })
    serve({
      'GET /api/me/api-keys': async () => {
        if (callsTo('GET', '/api/me/api-keys').length === 1) {
          return Response.json(page([KEY]))
        }
        await refreshed
        return Response.json(page([]))
      },
      'DELETE /api/me/api-keys/k_1': () => noContent(),
    })
    renderPage(<ApiKeysSection />)

    await chooseRowAction('Laptop', 'Revoke')
    const confirm = await screen.findByRole('alertdialog', {
      name: 'Revoke API key?',
    })
    await click(within(confirm).getByRole('button', { name: 'Revoke' }))
    await waitFor(() =>
      expect(callsTo('GET', '/api/me/api-keys')).toHaveLength(2)
    )
    expect(screen.queryByRole('alertdialog') === null).toBe(false)

    await act(async () => release())
    await screen.findByText('No API keys yet')
    expect(screen.queryByRole('alertdialog') === null).toBe(true)
  })

  test('revoking the last key leaves focus on its tab panel, not body', async () => {
    let keys = [KEY]
    serve({
      'GET /api/me': () => Response.json(ME),
      'GET /api/me/api-keys': () => Response.json(page(keys)),
      'DELETE /api/me/api-keys/k_1': () => {
        keys = []
        return noContent()
      },
    })
    renderPage(<Settings />)
    fireEvent.mouseDown(screen.getByRole('tab', { name: 'API keys' }), {
      button: 0,
    })

    const trigger = await screen.findByRole('button', {
      name: 'More actions for Laptop',
    })
    // Moving focus off the tab trigger blurs its roving-focus group.
    await act(async () => trigger.focus())
    await chooseRowAction('Laptop', 'Revoke')
    const confirm = await screen.findByRole('alertdialog', {
      name: 'Revoke API key?',
    })
    await click(within(confirm).getByRole('button', { name: 'Revoke' }))
    await screen.findByText('No API keys yet')

    await waitFor(() =>
      expect(
        document.activeElement ===
          screen.getByRole('tabpanel', { name: 'API keys' })
      ).toBe(true)
    )
  })
})

const usd = (amount: string) => ({ amount, currency: 'USD' as const })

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
    renderPage(<FriendRequests />)

    await screen.findByText('Ana')
    await screen.findByText('No sent requests')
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
    renderPage(<FriendRequests />)
    const handle = await screen.findByLabelText("Friend's handle")

    type(handle, 'Ana!')
    await click(screen.getByRole('button', { name: 'Send request' }))
    screen.getByText(/3 to 32 lowercase letters/)
    expect(callsTo('POST', '/api/friend-requests')).toHaveLength(0)

    type(handle, ' ana ')
    await click(screen.getByRole('button', { name: 'Send request' }))
    expect(callsTo('POST', '/api/friend-requests')[0]?.body).toEqual({
      handle: 'ana',
    })
    await screen.findByText('Friend request sent to @ana.')
    expect((handle as HTMLInputElement).value).toBe('')
  })

  test('explains an unknown handle on the field', async () => {
    serveRequests({
      'POST /api/friend-requests': () => apiError(404, 'Not found.'),
    })
    renderPage(<FriendRequests />)

    type(await screen.findByLabelText("Friend's handle"), 'ghost')
    await click(screen.getByRole('button', { name: 'Send request' }))
    await screen.findByText('No user has the handle @ghost.')
  })

  test('your own handle is refused on the field without sending', async () => {
    const me = { ...ME, handle: 'mia_b' }
    serveRequests({ 'GET /api/me': () => Response.json(me) })
    const { queryClient } = renderPage(<FriendRequests />)
    await act(async () => {
      queryClient.setQueryData(['me'], me)
    })

    type(await screen.findByLabelText("Friend's handle"), 'mia_b')
    await click(screen.getByRole('button', { name: 'Send request' }))

    await screen.findByText("That's your own handle.")
    expect(callsTo('POST', '/api/friend-requests')).toHaveLength(0)
  })

  test('accept and decline post the decision with no body', async () => {
    serveRequests({
      'POST /api/friend-requests/r_1/accept': () =>
        Response.json({ ...REQUEST_FROM_ANA, status: 'accepted' }),
      'POST /api/friend-requests/r_2/decline': () =>
        Response.json({ ...REQUEST_FROM_BOB, status: 'declined' }),
    })
    renderPage(<FriendRequests />)

    await click(
      await screen.findByRole('button', { name: "Accept Ana's request" })
    )
    await chooseRowAction('Bob', 'Decline')

    expect(callsTo('POST', '/api/friend-requests/r_1/accept')).toEqual([
      expect.objectContaining({ body: undefined }),
    ])
    await waitFor(() =>
      expect(callsTo('POST', '/api/friend-requests/r_2/decline')).toEqual([
        expect.objectContaining({ body: undefined }),
      ])
    )
    await screen.findByText('You and Ana are now friends.')
    await waitFor(() =>
      expect(
        callsTo('GET', '/api/friend-requests').length
      ).toBeGreaterThanOrEqual(4)
    )
  })

  test('accepting a friend request refreshes Borrow', async () => {
    serveRequests({
      'POST /api/friend-requests/r_1/accept': () =>
        Response.json({ ...REQUEST_FROM_ANA, status: 'accepted' }),
    })
    const borrowStale = seedBorrow(renderPage(<FriendRequests />).queryClient)

    await click(
      await screen.findByRole('button', { name: "Accept Ana's request" })
    )
    await screen.findByText('You and Ana are now friends.')
    await waitFor(() => expect(borrowStale()).toBe(true))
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
    renderPage(
      <>
        <FriendsList />
        <ApiKeysSection />
      </>
    )

    await screen.findByText('-$1.50')
    await screen.findByText('Laptop')
    const unrelatedFetches = callsTo('GET', '/api/me/api-keys').length
    await chooseRowAction('Ana', 'Remove')
    const confirm = await screen.findByRole('alertdialog', {
      name: 'Remove Ana?',
    })
    await click(within(confirm).getByRole('button', { name: 'Remove friend' }))

    expect(callsTo('DELETE', '/api/friends/u_ana')).toHaveLength(1)
    await screen.findByText('No friends yet')
    await waitFor(() =>
      expect(callsTo('GET', '/api/me/api-keys').length).toBeGreaterThan(
        unrelatedFetches
      )
    )
  })

  test('cancelling a removal returns focus to the row menu', async () => {
    serve({
      'GET /api/friends': () =>
        Response.json(
          page([{ user: ANA, since: '2026-04-02T00:00:00Z', net: usd('0') }])
        ),
    })
    renderPage(<FriendsList />)

    const trigger = await chooseRowAction('Ana', 'Remove')
    const confirm = await screen.findByRole('alertdialog', {
      name: 'Remove Ana?',
    })
    await click(within(confirm).getByRole('button', { name: 'Cancel' }))

    await waitFor(() => expect(document.activeElement === trigger).toBe(true))
  })

  test('removing a friend who is already gone closes and says so', async () => {
    let friends: Schemas['Friend'][] = [
      { user: ANA, since: '2026-04-02T00:00:00Z', net: usd('0') },
    ]
    serve({
      'GET /api/friends': () => Response.json(page(friends)),
      'DELETE /api/friends/u_ana': () => {
        friends = []
        return apiError(404, 'not found')
      },
    })
    renderPage(<FriendsList />)

    await chooseRowAction('Ana', 'Remove')
    const confirm = await screen.findByRole('alertdialog', {
      name: 'Remove Ana?',
    })
    await click(within(confirm).getByRole('button', { name: 'Remove friend' }))

    await screen.findByText('Ana was already removed.')
    expect(screen.queryByRole('alertdialog') === null).toBe(true)
    await screen.findByText('No friends yet')
  })

  test('a failed removal shows its error without waiting for the refresh', async () => {
    serve({
      'GET /api/friends': () =>
        callsTo('GET', '/api/friends').length === 1
          ? Response.json(
              page([
                { user: ANA, since: '2026-04-02T00:00:00Z', net: usd('0') },
              ])
            )
          : new Promise<Response>(() => {}),
      'DELETE /api/friends/u_ana': () => {
        throw new TypeError('Failed to fetch')
      },
    })
    renderPage(<FriendsList />)

    await chooseRowAction('Ana', 'Remove')
    const confirm = await screen.findByRole('alertdialog', {
      name: 'Remove Ana?',
    })
    await click(within(confirm).getByRole('button', { name: 'Remove friend' }))

    await within(confirm).findByText(
      "Can't reach the server. Check your connection and try again."
    )
    expect(callsTo('GET', '/api/friends')).toHaveLength(2)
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
      'GET /api/balances': () =>
        Response.json({
          total: usd('0'),
          you_owe: usd('0'),
          you_are_owed: usd('0'),
          entries: [],
          unresolved_count: 0,
        }),
      'GET /api/borrow': () => Response.json(page([])),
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
    renderPage(<GroupsSection />)
    await screen.findByText('No groups yet')

    await click(screen.getByRole('button', { name: 'Create group' }))
    const dialog = await screen.findByRole('dialog', { name: 'Create group' })
    await click(within(dialog).getByRole('button', { name: 'Create group' }))
    within(dialog).getByText('Name is required.')

    type(within(dialog).getByLabelText('Name'), ' Night owls ')
    await click(within(dialog).getByRole('button', { name: 'Create group' }))

    expect(callsTo('POST', '/api/groups')[0]?.body).toEqual({
      name: 'Night owls',
    })
    await screen.findByRole('heading', { name: 'Night owls' })
  })

  test('a group shows its balance and the providers shared through it', async () => {
    const balances: Schemas['BalanceSummary'] = {
      total: usd('-4.5'),
      you_owe: usd('4.5'),
      you_are_owed: usd('0'),
      entries: [
        {
          counterparty: { type: 'user', id: GROUP.id, display_name: 'Not it' },
          net: usd('9'),
        },
        {
          counterparty: {
            type: 'group',
            id: GROUP.id,
            display_name: 'GPU pool',
          },
          net: usd('-4.5'),
        },
      ],
      unresolved_count: 0,
    }
    const shared: Schemas['Borrowable'] = {
      provider: {
        id: 'p_1',
        kind: 'anthropic',
        display_name: 'Claude Team',
        models: [{ id: 'claude-sonnet' }],
      },
      owner: ANA,
      via: { type: 'group', id: GROUP.id, display_name: GROUP.name },
      usable: false,
    }
    serveGroup(GROUP, {
      'GET /api/balances': () => Response.json(balances),
      'GET /api/borrow': () => Response.json(page([shared])),
    })
    renderPage(<GroupsSection />)
    await openGroup('GPU pool')

    const balance = await screen.findByRole('region', { name: 'Group balance' })
    await within(balance).findByText('-$4.50')
    within(balance).getByText('You owe the group')

    const providers = screen.getByRole('region', {
      name: 'Providers shared in this group',
    })
    await within(providers).findByText('Claude Team')
    within(providers).getByText('Ana (@ana)')
    within(providers).getByText('Not shared')
    expect(wrapsText(providers, 'Claude Team')).toBe(true)
    expect(callsTo('GET', '/api/borrow')[0]?.search).toContain(
      `group_id=${GROUP.id}`
    )
  })

  test('a group with no balance or providers says so', async () => {
    serveGroup(GROUP)
    renderPage(<GroupsSection />)
    await openGroup('GPU pool')

    const balance = await screen.findByRole('region', { name: 'Group balance' })
    await within(balance).findByText('No expenses in this group yet.')
    await within(
      screen.getByRole('region', { name: 'Providers shared in this group' })
    ).findByText('Nothing is shared in this group yet.')
  })

  test('an owner adds a friend and removes a member', async () => {
    serveGroup(GROUP)
    renderPage(<GroupsSection />)
    await openGroup('GPU pool')

    const select = await screen.findByLabelText('Friend to add')
    await waitFor(() =>
      expect(
        within(select).queryByRole('option', { name: /Ana/ }) !== null
      ).toBe(true)
    )
    expect(within(select).queryByRole('option', { name: /Bob/ }) === null).toBe(
      true
    )
    type(select, ANA.id)
    await click(screen.getByRole('button', { name: 'Add member' }))
    expect(callsTo('POST', '/api/groups/g_1/members')[0]?.body).toEqual({
      user_id: 'u_ana',
    })

    await chooseRowAction('Bob', 'Remove')
    const confirm = await screen.findByRole('alertdialog', {
      name: 'Remove Bob?',
    })
    await click(within(confirm).getByRole('button', { name: 'Remove member' }))
    expect(callsTo('DELETE', '/api/groups/g_1/members/u_bob')).toHaveLength(1)
    await waitFor(() =>
      expect(
        screen.queryByRole('button', { name: 'More actions for Bob' }) === null
      ).toBe(true)
    )
    screen.getByText('@me · Joined', { exact: false })
    expect(
      screen.queryByRole('button', { name: 'More actions for Mia' }) === null
    ).toBe(true)
  })

  test('removing a member refreshes Borrow', async () => {
    serveGroup(GROUP)
    const borrowStale = seedBorrow(renderPage(<GroupsSection />).queryClient)
    await openGroup('GPU pool')

    await chooseRowAction('Bob', 'Remove')
    const confirm = await screen.findByRole('alertdialog', {
      name: 'Remove Bob?',
    })
    await click(within(confirm).getByRole('button', { name: 'Remove member' }))
    expect(callsTo('DELETE', '/api/groups/g_1/members/u_bob')).toHaveLength(1)
    await waitFor(() => expect(borrowStale()).toBe(true))
  })

  test('an owner edits the group with PATCH', async () => {
    serveGroup(GROUP, {
      'PATCH /api/groups/g_1': () =>
        Response.json({ ...GROUP, name: 'GPU pool 2' }),
    })
    renderPage(<GroupsSection />)
    await openGroup('GPU pool')

    await click(screen.getByRole('button', { name: 'Edit group' }))
    const dialog = await screen.findByRole('dialog', { name: 'Edit group' })
    type(within(dialog).getByLabelText('Name'), 'GPU pool 2')
    await click(within(dialog).getByRole('button', { name: 'Save changes' }))

    expect(callsTo('PATCH', '/api/groups/g_1')[0]?.body).toEqual({
      name: 'GPU pool 2',
      description: '',
    })
  })

  function serveRoles(
    myRole: Schemas['Group']['my_role'],
    members: Schemas['GroupMember'][]
  ) {
    serveGroup(
      { ...GROUP, my_role: myRole },
      { 'GET /api/groups/g_1/members': () => Response.json(page(members)) }
    )
  }
  const member = (
    user: typeof ANA,
    role: Schemas['GroupMember']['role']
  ): Schemas['GroupMember'] => ({ user, role, joined_at: GROUP.created_at })
  const CAT = { id: 'u_cat', handle: 'cat', display_name: 'Cat' }

  test('an admin may remove a plain member but not another admin or the owner', async () => {
    serveRoles('admin', [
      member(BOB, 'owner'),
      member(ME_REF, 'admin'),
      member(ANA, 'admin'),
      member(CAT, 'member'),
    ])
    renderPage(<GroupsSection />)
    await openGroup('GPU pool')

    await screen.findByRole('button', { name: 'More actions for Cat' })
    for (const name of ['Ana', 'Bob']) {
      expect(
        screen.queryByRole('button', { name: `More actions for ${name}` }) ===
          null
      ).toBe(true)
    }
    await chooseRowAction('Cat', 'Remove')
    await screen.findByRole('alertdialog', { name: 'Remove Cat?' })
  })

  test('the owner may remove an admin', async () => {
    serveRoles('owner', [member(ME_REF, 'owner'), member(ANA, 'admin')])
    renderPage(<GroupsSection />)
    await openGroup('GPU pool')

    await chooseRowAction('Ana', 'Remove')
    await screen.findByRole('alertdialog', { name: 'Remove Ana?' })
  })

  test('a plain member can only leave, which returns to the list', async () => {
    serveGroup(
      { ...GROUP, my_role: 'member' },
      { 'DELETE /api/groups/g_1/members/u_me': noContent }
    )
    renderPage(<GroupsSection />)
    await openGroup('GPU pool')

    await screen.findByRole('button', { name: 'More actions for Mia' })
    expect(screen.queryByRole('button', { name: 'Edit group' }) === null).toBe(
      true
    )
    expect(screen.queryByLabelText('Friend to add') === null).toBe(true)
    expect(
      screen.queryByRole('button', { name: 'More actions for Bob' }) === null
    ).toBe(true)

    const trigger = await chooseRowAction('Mia', 'Leave group')
    let confirm = await screen.findByRole('alertdialog', {
      name: 'Leave GPU pool?',
    })
    await click(within(confirm).getByRole('button', { name: 'Cancel' }))
    await waitFor(() => expect(document.activeElement === trigger).toBe(true))

    await chooseRowAction('Mia', 'Leave group')
    confirm = await screen.findByRole('alertdialog', {
      name: 'Leave GPU pool?',
    })
    await click(within(confirm).getByRole('button', { name: 'Leave group' }))
    expect(callsTo('DELETE', '/api/groups/g_1/members/u_me')).toHaveLength(1)
    await screen.findByRole('button', { name: 'Open GPU pool' })
  })

  test('a 403 on add reports it and refetches the role', async () => {
    serveGroup(GROUP, {
      'POST /api/groups/g_1/members': () =>
        apiError(403, 'Only owners and admins can add members.'),
    })
    renderPage(<GroupsSection />)
    await openGroup('GPU pool')

    const select = await screen.findByLabelText('Friend to add')
    await waitFor(() =>
      expect(
        within(select).queryByRole('option', { name: /Ana/ }) !== null
      ).toBe(true)
    )
    const before = callsTo('GET', '/api/groups/g_1').length
    type(select, ANA.id)
    await click(screen.getByRole('button', { name: 'Add member' }))

    await screen.findByText("You don't have permission to do that.")
    await waitFor(() =>
      expect(callsTo('GET', '/api/groups/g_1').length).toBeGreaterThan(before)
    )
  })

  test('leaving a group you are no longer in returns to the list', async () => {
    serveGroup(
      { ...GROUP, my_role: 'member' },
      {
        'DELETE /api/groups/g_1/members/u_me': () => apiError(404, 'not found'),
      }
    )
    renderPage(<GroupsSection />)
    await openGroup('GPU pool')

    await chooseRowAction('Mia', 'Leave group')
    const confirm = await screen.findByRole('alertdialog', {
      name: 'Leave GPU pool?',
    })
    await click(within(confirm).getByRole('button', { name: 'Leave group' }))

    await screen.findByText("You're no longer in GPU pool.")
    await screen.findByRole('button', { name: 'Open GPU pool' })
  })

  test('removing a member who is already gone closes and says so', async () => {
    serveGroup(GROUP, {
      'DELETE /api/groups/g_1/members/u_bob': () => apiError(404, 'not found'),
    })
    renderPage(<GroupsSection />)
    await openGroup('GPU pool')

    await chooseRowAction('Bob', 'Remove')
    const confirm = await screen.findByRole('alertdialog', {
      name: 'Remove Bob?',
    })
    await click(within(confirm).getByRole('button', { name: 'Remove member' }))

    await screen.findByText('Bob was already removed.')
    expect(screen.queryByRole('alertdialog') === null).toBe(true)
  })

  test('adding someone who unfriended you says so on the field', async () => {
    serveGroup(GROUP, {
      'POST /api/groups/g_1/members': () => apiError(404, 'not found'),
    })
    renderPage(<GroupsSection />)
    await openGroup('GPU pool')

    const select = await screen.findByLabelText('Friend to add')
    await waitFor(() =>
      expect(
        within(select).queryByRole('option', { name: /Ana/ }) !== null
      ).toBe(true)
    )
    type(select, ANA.id)
    await click(screen.getByRole('button', { name: 'Add member' }))

    await waitFor(() =>
      expect(describedText(select)).toContain(
        "Ana is no longer your friend, so you can't add them."
      )
    )
  })

  test('a group that is gone says so without a retry that cannot work', async () => {
    serveGroup(GROUP, {
      'GET /api/groups/g_1': () => apiError(404, 'not found'),
    })
    renderPage(<GroupsSection />)
    await click(await screen.findByRole('button', { name: 'Open GPU pool' }))

    const alert = await screen.findByRole('alert')
    expect(alert.textContent).toBe(
      "This group doesn't exist or you're no longer a member."
    )
    expect(within(alert).queryByRole('button') === null).toBe(true)
  })

  test('long names wrap: Groups › Group', async () => {
    serveGroup(GROUP)
    renderPage(<GroupsSection />)

    const list = await screen.findByRole('list', { name: 'Groups' })
    expect(wrapsText(list, 'GPU pool')).toBe(true)
  })

  test('long names wrap: the group heading and member rows', async () => {
    serveGroup(GROUP)
    renderPage(<GroupsSection />)
    await openGroup('GPU pool')

    expect(wraps(screen.getByRole('heading', { name: 'GPU pool' }))).toBe(true)
    const list = await screen.findByRole('list', {
      name: 'Members of GPU pool',
    })
    await waitFor(() => expect(wrapsText(list, 'Bob')).toBe(true))
  })
})

describe('Security', () => {
  const CURRENT = 'synthetic-current-value'
  const NEXT = 'synthetic-next-value-0001'

  async function openPasswordDialog() {
    await click(screen.getByRole('button', { name: 'Change password' }))
    const dialog = await screen.findByRole('dialog', {
      name: 'Change password',
    })
    const field = (label: string) =>
      within(dialog).getByLabelText(label) as HTMLInputElement
    return { dialog, field }
  }

  test('logs out other sessions only after confirming, keeping this one', async () => {
    serve({ 'POST /api/auth/logout-all': noContent })
    renderPage(<SecurityCard />)

    await click(screen.getByRole('button', { name: 'Log out other sessions' }))
    const confirm = await screen.findByRole('alertdialog')
    expect(callsTo('POST', '/api/auth/logout-all').length).toBe(0)

    await click(within(confirm).getByRole('button', { name: 'Log out others' }))
    await screen.findByText('Signed out of every other session.')
    expect(
      JSON.stringify(callsTo('POST', '/api/auth/logout-all')[0]?.body)
    ).toBe('{"keep_current":true}')
    await waitFor(() =>
      expect(screen.queryByRole('alertdialog') === null).toBe(true)
    )
  })

  test('password form validates, then maps server field errors onto inputs', async () => {
    serve({
      'POST /api/me/password': () =>
        Response.json(
          {
            error: {
              code: 'validation_failed',
              message: 'Some fields are invalid.',
              fields: { current_password: 'Current password is wrong.' },
            },
          },
          { status: 400 }
        ),
    })
    renderPage(<SecurityCard />)
    const { dialog, field } = await openPasswordDialog()

    expect(field('Current password').autocomplete).toBe('current-password')
    expect(field('New password').autocomplete).toBe('new-password')
    expect(field('Confirm new password').type).toBe('password')

    type(field('Current password'), CURRENT)
    type(field('New password'), 'too-short')
    type(field('Confirm new password'), 'different')
    await click(within(dialog).getByRole('button', { name: 'Change password' }))
    within(dialog).getByText('Password must be at least 12 characters.')
    within(dialog).getByText('Passwords do not match.')
    expect(callsTo('POST', '/api/me/password').length).toBe(0)

    type(field('New password'), NEXT)
    type(field('Confirm new password'), NEXT)
    await click(within(dialog).getByRole('button', { name: 'Change password' }))

    await within(dialog).findByText('Current password is wrong.')
    expect(field('Current password').getAttribute('aria-invalid')).toBe('true')
    expect(field('New password').getAttribute('aria-invalid')).toBe('false')
    expect(within(dialog).queryByRole('alert') === null).toBe(true)
  })

  test("the server's wrong current password reads as a plain sentence on that field", async () => {
    serve({
      'POST /api/me/password': () =>
        Response.json(
          {
            error: {
              code: 'validation_failed',
              message: 'Some fields are invalid.',
              fields: { current_password: 'is incorrect' },
            },
          },
          { status: 400 }
        ),
    })
    renderPage(<SecurityCard />)
    const { dialog, field } = await openPasswordDialog()

    type(field('Current password'), CURRENT)
    type(field('New password'), NEXT)
    type(field('Confirm new password'), NEXT)
    await click(within(dialog).getByRole('button', { name: 'Change password' }))

    await within(dialog).findByText('Your current password is incorrect.')
    expect(within(dialog).queryByText('is incorrect') === null).toBe(true)
    expect(field('Current password').getAttribute('aria-invalid')).toBe('true')
    expect(describedText(field('Current password'))).toContain(
      'Your current password is incorrect.'
    )
  })

  test('a busy server asks to retry in a few seconds', async () => {
    serve({
      'POST /api/me/password': () =>
        Response.json(
          { error: { code: 'server_busy', message: 'busy' } },
          { status: 503 }
        ),
    })
    renderPage(<SecurityCard />)
    const { dialog, field } = await openPasswordDialog()

    type(field('Current password'), CURRENT)
    type(field('New password'), NEXT)
    type(field('Confirm new password'), NEXT)
    await click(within(dialog).getByRole('button', { name: 'Change password' }))

    await within(dialog).findByText(
      'The server is busy. Try again in a few seconds.'
    )
  })

  test('a password change posts both values once and closes with a toast', async () => {
    serve({ 'POST /api/me/password': noContent })
    const queryClient = renderPage(<SecurityCard />).queryClient
    const { dialog, field } = await openPasswordDialog()

    type(field('Current password'), CURRENT)
    type(field('New password'), NEXT)
    type(field('Confirm new password'), NEXT)
    await click(within(dialog).getByRole('button', { name: 'Change password' }))

    await screen.findByText(
      'Password changed. Your other sessions were signed out.'
    )
    expect(JSON.stringify(callsTo('POST', '/api/me/password')[0]?.body)).toBe(
      JSON.stringify({ current_password: CURRENT, new_password: NEXT })
    )
    await waitFor(() =>
      expect(screen.queryByRole('dialog') === null).toBe(true)
    )
    await waitFor(() =>
      expect(queryClient.getMutationCache().getAll().length).toBe(0)
    )
    expect(document.body.innerHTML.includes(NEXT)).toBe(false)
  })
})

describe('Connect OpenCode', () => {
  const TOKEN = 'tss_fake_session_for_tests_only'
  const PASSWORD = 'correct horse battery'
  const EXPIRES_AT = '2027-02-02T10:00:00Z'

  function serveLogin(login: Handler) {
    serve({
      'GET /api/me': () => Response.json(ME),
      'POST /api/auth/login': login,
    })
  }

  const issued = () =>
    Response.json({ token: TOKEN, expires_at: EXPIRES_AT, user: ME })

  async function submitPassword() {
    await click(await screen.findByRole('button', { name: 'Connect OpenCode' }))
    const dialog = await screen.findByRole('dialog', {
      name: 'Connect OpenCode',
    })
    const password = within(dialog).getByLabelText(
      'Password'
    ) as HTMLInputElement
    type(password, PASSWORD)
    await click(within(dialog).getByRole('button', { name: 'Get token' }))
    return { dialog, password }
  }

  test('signs in as the current user in bearer mode', async () => {
    serveLogin(issued)
    renderPage(<ConnectOpenCodeCard />)

    await submitPassword()
    await screen.findByRole('dialog', { name: 'Copy your session token' })

    expect(JSON.stringify(callsTo('POST', '/api/auth/login')[0]?.body)).toBe(
      JSON.stringify({
        handle: ME.handle,
        password: PASSWORD,
        session_mode: 'bearer',
      })
    )
  })

  test('shows the token once and drops it on Done', async () => {
    serveLogin(issued)
    const queryClient = renderPage(<ConnectOpenCodeCard />).queryClient

    await submitPassword()
    const reveal = await screen.findByRole('dialog', {
      name: 'Copy your session token',
    })
    expect(
      (within(reveal).getByLabelText('Session token') as HTMLInputElement)
        .value === TOKEN
    ).toBe(true)
    expect(reveal.textContent?.includes('TOKEN_SPLITWISE_SESSION_TOKEN')).toBe(
      true
    )
    expect(reveal.textContent?.includes('60 days')).toBe(true)

    fireEvent.keyDown(reveal, { key: 'Escape' })
    await new Promise((resolve) => setTimeout(resolve, 50))
    expect(
      screen.queryByRole('dialog', { name: 'Copy your session token' }) !== null
    ).toBe(true)

    await click(within(reveal).getByRole('button', { name: 'Done' }))
    await waitFor(() =>
      expect(screen.queryByRole('dialog') === null).toBe(true)
    )
    expect(document.body.innerHTML.includes(TOKEN)).toBe(false)
    const cached = JSON.stringify([
      queryClient
        .getQueryCache()
        .getAll()
        .map((query) => query.state),
      queryClient
        .getMutationCache()
        .getAll()
        .map((mutation) => mutation.state),
    ])
    expect(cached.includes(TOKEN)).toBe(false)
    expect(cached.includes(PASSWORD)).toBe(false)
  })

  test('a wrong password shows a field error and clears the field', async () => {
    serveLogin(() =>
      Response.json(
        { error: { code: 'unauthenticated', message: 'invalid credentials' } },
        { status: 401 }
      )
    )
    renderPage(<ConnectOpenCodeCard />)

    const { dialog, password } = await submitPassword()

    await within(dialog).findByText('Password is incorrect.')
    expect(password.value).toBe('')
    expect(password.getAttribute('aria-invalid')).toBe('true')
    expect(document.body.innerHTML.includes(TOKEN)).toBe(false)
    expect(
      screen.queryByRole('dialog', { name: 'Copy your session token' }) === null
    ).toBe(true)
  })

  test('writes nothing to web storage', async () => {
    serveLogin(issued)
    renderPage(<ConnectOpenCodeCard />)
    const local = spyOn(window.localStorage, 'setItem')
    const session = spyOn(window.sessionStorage, 'setItem')
    try {
      await submitPassword()
      await screen.findByRole('dialog', { name: 'Copy your session token' })

      expect(
        Array.from(document.querySelectorAll('input')).some(
          (input) => input.value === PASSWORD
        )
      ).toBe(false)
      expect(local.mock.calls.length + session.mock.calls.length).toBe(0)
    } finally {
      local.mockRestore()
      session.mockRestore()
    }
  })
})

describe('dialog focus', () => {
  const focusIsInside = (dialog: HTMLElement) =>
    dialog.contains(document.activeElement)

  async function openFrom(name: string, dialogName: string) {
    const trigger = await screen.findByRole('button', { name })
    trigger.focus()
    await click(trigger)
    const dialog = await screen.findByRole('dialog', { name: dialogName })
    await waitFor(() => expect(focusIsInside(dialog)).toBe(true))
    return { trigger, dialog }
  }

  const focusReturnsTo = (trigger: HTMLElement) =>
    waitFor(() => expect(document.activeElement === trigger).toBe(true))

  test('Escape returns focus from the lazy Connect OpenCode dialog', async () => {
    serve({ 'GET /api/me': () => Response.json(ME) })
    renderPage(<ConnectOpenCodeCard />)

    const { trigger } = await openFrom('Connect OpenCode', 'Connect OpenCode')
    fireEvent.keyDown(document.activeElement!, { key: 'Escape' })

    await focusReturnsTo(trigger)
  })

  test('Done returns focus after the token is shown', async () => {
    serve({
      'GET /api/me': () => Response.json(ME),
      'POST /api/auth/login': () =>
        Response.json({
          token: 'tss_fake_session_for_tests_only',
          expires_at: '2027-02-02T10:00:00Z',
          user: ME,
        }),
    })
    renderPage(<ConnectOpenCodeCard />)

    const { trigger, dialog } = await openFrom(
      'Connect OpenCode',
      'Connect OpenCode'
    )
    type(within(dialog).getByLabelText('Password'), 'correct horse battery')
    await click(within(dialog).getByRole('button', { name: 'Get token' }))
    const reveal = await screen.findByRole('dialog', {
      name: 'Copy your session token',
    })
    expect(
      document.activeElement ===
        within(reveal).getByRole('button', { name: 'Copy session token' })
    ).toBe(true)
    await click(within(reveal).getByRole('button', { name: 'Done' }))

    await focusReturnsTo(trigger)
  })

  test('the close button returns focus from the change-password dialog', async () => {
    renderPage(<SecurityCard />)

    const { trigger, dialog } = await openFrom(
      'Change password',
      'Change password'
    )
    await click(within(dialog).getByRole('button', { name: 'Close' }))

    await focusReturnsTo(trigger)
  })
})

describe('long names wrap instead of being cut', () => {
  test('the profile display name', async () => {
    serve({ 'GET /api/me': () => Response.json(ME) })
    renderPage(<Settings />)

    expect(wraps(await screen.findByText('Mia'))).toBe(true)
  })

  test('API keys › Name', async () => {
    serve({ 'GET /api/me/api-keys': () => Response.json(page([KEY])) })
    renderPage(<ApiKeysSection />)

    const list = await screen.findByRole('list', { name: 'API keys' })
    expect(wrapsText(list, 'Laptop')).toBe(true)
  })

  test('Friends › Friend', async () => {
    serve({
      'GET /api/friends': () =>
        Response.json(
          page([
            {
              user: ANA,
              since: '2026-04-02T00:00:00Z',
              net: { amount: '0', currency: 'USD' },
            },
          ])
        ),
    })
    renderPage(<FriendsList />)

    const list = await screen.findByRole('list', { name: 'Friends' })
    expect(wrapsText(list, 'Ana')).toBe(true)
  })

  test.each(['incoming', 'outgoing'])(
    'a friend request, %s',
    async (direction) => {
      const request: Schemas['FriendRequest'] = {
        id: 'r_1',
        from: direction === 'incoming' ? ANA : ME_REF,
        to: direction === 'incoming' ? ME_REF : ANA,
        status: 'pending',
        created_at: '2026-04-01T00:00:00Z',
      }
      serve({
        'GET /api/friend-requests': (r) =>
          Response.json(
            page(
              new URL(r.url).searchParams.get('direction') === direction
                ? [request]
                : []
            )
          ),
        'GET /api/friends': () => Response.json(page([])),
      })
      renderPage(<FriendRequests />)

      expect(wraps(await screen.findByText('Ana'))).toBe(true)
    }
  )
})
