import { describedText } from '@/test/aria'
import { mockFetch } from '@/test/fetch-mock'
import { renderPage } from '@/test/render'
import { useQuery } from '@tanstack/react-query'
import { act, fireEvent, screen, waitFor, within } from '@testing-library/react'
import { type Notification, unwrap } from '@token-splitwise/sdk'
import { afterEach, beforeEach, describe, expect, test } from 'bun:test'
import { toast } from 'sonner'
import { api } from '@/lib/api'
import { useEventStream } from '@/hooks/use-event-stream'
import { Notifications } from './index'

type Handler = (request: Request) => Response | Promise<Response>

const SHARE_REQUEST: Notification = {
  id: 'n_1',
  kind: 'share_request',
  title: 'Ana asked to borrow GPT',
  body: 'Up to $5.00 this week.',
  created_at: '2026-11-30T10:00:00Z',
}
const READ: Notification = {
  id: 'n_0',
  kind: 'share_created',
  title: 'Bob shared Claude with you',
  created_at: '2026-11-29T10:00:00Z',
  read_at: '2026-11-29T11:00:00Z',
}
const SETTLED: Notification = {
  id: 'n_2',
  kind: 'settlement_decided',
  title: 'Ana confirmed your payment',
  created_at: '2026-11-30T12:00:00Z',
}

const page = (items: Notification[]) => ({ items, next_cursor: null })

// Sonner keeps toasts in module state and replays them to a new Toaster.
afterEach(() => {
  toast.dismiss()
})

function serve(routes: Record<string, Handler>) {
  mockFetch((request) => {
    const { pathname } = new URL(request.url)
    const route = routes[`${request.method} ${pathname}`]
    if (!route) throw new Error(`No route for ${request.method} ${pathname}`)
    return route(request)
  })
}

function renderNotifications() {
  return renderPage(<Notifications />)
}

describe('Notifications list', () => {
  test('shows a loading state, then notifications with unread marked', async () => {
    let release = () => {}
    const gate = new Promise<void>((resolve) => (release = resolve))
    serve({
      'GET /api/notifications': async () => {
        await gate
        return Response.json(page([SHARE_REQUEST, READ]))
      },
    })
    renderNotifications()

    screen.getByText('Loading notifications…')
    release()

    const unread = (await screen.findByText(SHARE_REQUEST.title)).closest('li')!
    expect(unread.textContent).toContain('Unread')
    expect(unread.textContent).toContain('Up to $5.00 this week.')
    const read = screen.getByText(READ.title).closest('li')!
    expect(read.textContent).not.toContain('Unread')
    expect(within(read).queryByRole('button') === null).toBe(true)
  })

  test('each mark-as-read button is described by its own body', async () => {
    const revoked = (id: string, provider: string): Notification => ({
      id,
      kind: 'share_changed',
      title: 'Share revoked',
      body: `Ana revoked your share of ${provider}.`,
      created_at: '2026-11-30T10:00:00Z',
    })
    serve({
      'GET /api/notifications': () =>
        Response.json(
          page([revoked('n_3', 'Claude'), revoked('n_4', 'GPT'), SETTLED])
        ),
    })
    renderNotifications()

    const [claude, gpt] = await screen.findAllByRole('button', {
      name: 'Mark “Share revoked” as read',
    })
    expect(describedText(claude!)).toBe('Ana revoked your share of Claude.')
    expect(describedText(gpt!)).toBe('Ana revoked your share of GPT.')
    const bodiless = screen.getByRole('button', {
      name: `Mark “${SETTLED.title}” as read`,
    })
    expect(bodiless.hasAttribute('aria-describedby')).toBe(false)
  })

  test('the Unread tab asks the server for unread only', async () => {
    const searches: string[] = []
    serve({
      'GET /api/notifications': (request) => {
        searches.push(new URL(request.url).search)
        return Response.json(page([]))
      },
    })
    renderNotifications()
    await screen.findByText('No notifications yet')

    fireEvent.mouseDown(screen.getByRole('tab', { name: 'Unread' }), {
      button: 0,
    })
    await screen.findByText('You are all caught up')
    expect(searches).toEqual(['', '?unread=true'])

    fireEvent.click(
      screen.getByRole('button', { name: 'Show all notifications' })
    )
    expect(
      screen.getByRole('tab', { name: 'All' }).getAttribute('aria-selected')
    ).toBe('true')
  })

  test('Load more fetches the next page by cursor', async () => {
    const searches: string[] = []
    serve({
      'GET /api/notifications': (request) => {
        const { search } = new URL(request.url)
        searches.push(search)
        return Response.json(
          search === '?cursor=c2'
            ? page([READ])
            : { items: [SHARE_REQUEST], next_cursor: 'c2' }
        )
      },
    })
    renderNotifications()

    fireEvent.click(await screen.findByRole('button', { name: 'Load more' }))

    await screen.findByText(READ.title)
    expect(searches).toEqual(['', '?cursor=c2'])
    expect(screen.queryByRole('button', { name: 'Load more' }) === null).toBe(
      true
    )
  })

  test('shows the error and retries on request', async () => {
    let calls = 0
    serve({
      'GET /api/notifications': () =>
        ++calls === 1
          ? Response.json(
              { error: { code: 'internal', message: 'Server unavailable.' } },
              { status: 500 }
            )
          : Response.json(page([SHARE_REQUEST])),
    })
    renderNotifications()

    const alert = (
      await screen.findByText("Couldn't load notifications.")
    ).closest('[role=alert]') as HTMLElement
    expect(alert.textContent).toContain('Server unavailable.')
    fireEvent.click(within(alert).getByRole('button', { name: 'Try again' }))
    await screen.findByText(SHARE_REQUEST.title)
  })

  test('marks one notification read and refreshes the list', async () => {
    const bodies: unknown[] = []
    let readAt: string | undefined
    serve({
      'GET /api/notifications': () =>
        Response.json(page([{ ...SHARE_REQUEST, read_at: readAt }, READ])),
      'POST /api/notifications/read': async (request) => {
        bodies.push(await request.json())
        readAt = '2026-11-30T13:00:00Z'
        return new Response(null, { status: 204 })
      },
    })
    renderNotifications()

    fireEvent.click(
      await screen.findByRole('button', {
        name: `Mark “${SHARE_REQUEST.title}” as read`,
      })
    )

    await waitFor(() =>
      expect(
        screen.getByText(SHARE_REQUEST.title).closest('li')!.textContent
      ).not.toContain('Unread')
    )
    expect(bodies).toEqual([{ ids: ['n_1'] }])
  })

  test('Mark all as read sends only the unread ids', async () => {
    const bodies: unknown[] = []
    serve({
      'GET /api/notifications': () =>
        Response.json(page([SHARE_REQUEST, READ, SETTLED])),
      'POST /api/notifications/read': async (request) => {
        bodies.push(await request.json())
        return new Response(null, { status: 204 })
      },
    })
    renderNotifications()

    fireEvent.click(
      await screen.findByRole('button', { name: 'Mark all as read' })
    )
    await waitFor(() => expect(bodies).toEqual([{ ids: ['n_1', 'n_2'] }]))
  })

  test('says so in a toast when marking read fails', async () => {
    serve({
      'GET /api/notifications': () => Response.json(page([SHARE_REQUEST])),
      'POST /api/notifications/read': () =>
        Response.json(
          { error: { code: 'validation_failed', message: 'Too many ids.' } },
          { status: 400 }
        ),
    })
    renderNotifications()

    fireEvent.click(
      await screen.findByRole('button', { name: 'Mark all as read' })
    )
    await screen.findByText("Couldn't mark notifications as read.")
    screen.getByText('Too many ids.')
  })
})

class FakeEventSource {
  static readonly CONNECTING = 0
  static readonly OPEN = 1
  static readonly CLOSED = 2
  static instances: FakeEventSource[] = []

  readyState = FakeEventSource.CONNECTING
  onopen: (() => void) | null = null
  onmessage: ((message: MessageEvent<string>) => void) | null = null
  onerror: (() => void) | null = null

  constructor(
    readonly url: string,
    readonly init?: EventSourceInit
  ) {
    FakeEventSource.instances.push(this)
  }

  close() {
    this.readyState = FakeEventSource.CLOSED
  }

  open() {
    act(() => {
      this.readyState = FakeEventSource.OPEN
      this.onopen?.()
    })
  }

  emit(data: string) {
    act(() => this.onmessage?.(new MessageEvent('message', { data })))
  }

  fail(readyState: number) {
    act(() => {
      this.readyState = readyState
      this.onerror?.()
    })
  }
}

const latestStream = () => FakeEventSource.instances.at(-1)!
const eventData = (notification: Notification) =>
  JSON.stringify({ type: 'notification', notification })

function StreamWithProbes() {
  useEventStream()
  const balances = useQuery({
    queryKey: ['balances'],
    queryFn: () => unwrap(api.GET('/balances')),
  })
  const friends = useQuery({
    queryKey: ['friends', 'options'],
    queryFn: () => unwrap(api.GET('/friends')),
  })
  return balances.isSuccess && friends.isSuccess ? <p>Probes loaded</p> : null
}

describe('useEventStream', () => {
  const realEventSource = globalThis.EventSource
  const fetches: Record<string, number> = {}
  let me: () => Response

  beforeEach(() => {
    FakeEventSource.instances = []
    globalThis.EventSource = FakeEventSource as unknown as typeof EventSource
    for (const key of Object.keys(fetches)) delete fetches[key]
    me = () => Response.json({ id: 'u_me', handle: 'me', display_name: 'Me' })
    let notifications = [SHARE_REQUEST]
    serve({
      'GET /api/notifications': () => {
        fetches.notifications = (fetches.notifications ?? 0) + 1
        const current = notifications
        notifications = [SETTLED, SHARE_REQUEST]
        return Response.json(page(current))
      },
      'GET /api/balances': () => {
        fetches.balances = (fetches.balances ?? 0) + 1
        return Response.json({})
      },
      'GET /api/friends': () => {
        fetches.friends = (fetches.friends ?? 0) + 1
        return Response.json({ items: [], next_cursor: null })
      },
      'GET /api/me': () => {
        fetches.me = (fetches.me ?? 0) + 1
        return me()
      },
    })
  })

  afterEach(() => {
    globalThis.EventSource = realEventSource
  })

  function renderStream() {
    return renderPage(
      <>
        <StreamWithProbes />
        <Notifications />
      </>
    )
  }

  test('opens one same-origin stream on the API base', async () => {
    renderStream()
    await screen.findByText(SHARE_REQUEST.title)

    expect(FakeEventSource.instances).toHaveLength(1)
    expect(latestStream().url).toBe('http://dashboard.test/api/events')
    expect(latestStream().init?.withCredentials).toBe(false)
  })

  test('an event refreshes notifications and the queries its kind affects, and toasts', async () => {
    renderStream()
    await screen.findByText(SHARE_REQUEST.title)
    await screen.findByText('Probes loaded')
    latestStream().open()

    latestStream().emit(eventData(SETTLED))

    await screen.findByText(SETTLED.title, {
      selector: '[data-sonner-toast] *',
    })
    await waitFor(() =>
      expect(screen.getAllByText(SETTLED.title).length).toBe(2)
    )
    expect(fetches.notifications).toBe(2)
    await waitFor(() => expect(fetches.balances).toBe(2))
    await waitFor(() => expect(fetches.friends).toBe(2))
  })

  test('a friend request refreshes the friend list it may change', async () => {
    renderStream()
    await screen.findByText('Probes loaded')
    latestStream().open()

    latestStream().emit(
      eventData({
        id: 'n_3',
        kind: 'friend_request',
        title: 'Cy sent you a friend request',
        created_at: '2026-11-30T13:00:00Z',
      })
    )

    await waitFor(() => expect(fetches.friends).toBe(2))
    expect(fetches.balances).toBe(1)
  })

  test('ignores a message that is not a valid event', async () => {
    renderStream()
    await screen.findByText(SHARE_REQUEST.title)
    latestStream().open()

    latestStream().emit('{"type":"notification","notification":{"id":"x"}}')
    latestStream().emit('not json')

    await new Promise((resolve) => setTimeout(resolve, 50))
    expect(fetches.notifications).toBe(1)
    expect(document.querySelector('[data-sonner-toast]') === null).toBe(true)
  })

  test('closes the stream on unmount', async () => {
    const { unmount } = renderStream()
    await screen.findByText(SHARE_REQUEST.title)
    const stream = latestStream()

    unmount()

    expect(stream.readyState).toBe(FakeEventSource.CLOSED)
  })

  test('leaves reconnecting to the browser while it is retrying', async () => {
    renderStream()
    await screen.findByText(SHARE_REQUEST.title)

    latestStream().fail(FakeEventSource.CONNECTING)

    await new Promise((resolve) => setTimeout(resolve, 50))
    expect(FakeEventSource.instances).toHaveLength(1)
    expect(fetches.me).toBeUndefined()
  })

  test('stays closed when the stream was refused for an expired session', async () => {
    me = () =>
      Response.json(
        { error: { code: 'unauthorized', message: 'Sign in again.' } },
        { status: 401 }
      )
    renderStream()
    await screen.findByText(SHARE_REQUEST.title)

    latestStream().fail(FakeEventSource.CLOSED)

    await waitFor(() => expect(fetches.me).toBe(1))
    await new Promise((resolve) => setTimeout(resolve, 1200))
    expect(FakeEventSource.instances).toHaveLength(1)
  })

  test('reconnects after a delay when the server refused the stream, then catches up', async () => {
    renderStream()
    await screen.findByText(SHARE_REQUEST.title)
    latestStream().fail(FakeEventSource.CLOSED)

    await new Promise((resolve) => setTimeout(resolve, 200))
    expect(FakeEventSource.instances).toHaveLength(1)
    await waitFor(() => expect(FakeEventSource.instances).toHaveLength(2), {
      timeout: 2000,
    })

    latestStream().open()
    await screen.findByText(SETTLED.title)
    expect(fetches.notifications).toBe(2)
  })
})
