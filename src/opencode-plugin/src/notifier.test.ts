import type { Notification } from '@token-splitwise/sdk'
import { expect, test } from 'bun:test'
import type { Config } from './config'
import { type NotifierOptions, type Toast, startNotifier } from './notifier'

const CONFIG: Config = {
  apiBaseUrl: 'http://api.test/api',
  proxyBaseUrl: 'http://api.test/v1',
  dashboardUrl: 'http://api.test',
  // Synthetic placeholder, not a credential.
  sessionToken: 'test-session-placeholder',
  apiKey: undefined,
}

function notification(
  id: string,
  extra: Partial<Notification> = {}
): Notification {
  return {
    id,
    kind: 'share_request',
    title: `Title ${id}`,
    created_at: '2026-12-04T10:15:30Z',
    ...extra,
  }
}

const message = (item: Notification) =>
  `id: ${item.id}\ndata: ${JSON.stringify({ type: 'notification', notification: item })}\n\n`

function openStream(...items: Notification[]) {
  const encoder = new TextEncoder()
  let sent = false
  return new Response(
    new ReadableStream<Uint8Array>({
      pull(controller) {
        if (sent) return new Promise<void>(() => {})
        sent = true
        controller.enqueue(encoder.encode(items.map(message).join('')))
      },
    }),
    { headers: { 'Content-Type': 'text/event-stream' } }
  )
}

const endedStream = (...items: Notification[]) =>
  new Response(items.map(message).join(''), {
    headers: { 'Content-Type': 'text/event-stream' },
  })

const unreadPage = (ids: string[], nextCursor: string | null = null) =>
  Response.json({
    items: ids.map((id) => notification(id)),
    next_cursor: nextCursor,
  })

const status = (code: number) =>
  Response.json({ error: { code: 'x', message: 'x' } }, { status: code })

function abortable(ms: number) {
  return (_: number, signal: AbortSignal | undefined) =>
    new Promise<void>((resolve) => {
      setTimeout(resolve, ms)
      signal?.addEventListener('abort', () => resolve(), { once: true })
    })
}

function start(
  routes: { events: Array<() => Response>; notifications?: () => Response },
  overrides: Partial<NotifierOptions> = {}
) {
  const toasts: Toast[] = []
  const saved: Array<string | undefined> = []
  const requests: Request[] = []
  const controller = new AbortController()
  const events = [...routes.events]
  const fetchStub = async (input: RequestInfo | URL, init?: RequestInit) => {
    const request = new Request(input, init)
    requests.push(request)
    const path = new URL(request.url).pathname
    if (path === '/api/notifications')
      return (routes.notifications ?? (() => unreadPage([])))()
    const next = events.shift()
    if (path !== '/api/events' || !next)
      throw new Error(`unexpected request ${path}`)
    return next()
  }
  const done = startNotifier({
    config: CONFIG,
    signal: controller.signal,
    toast: (toast) => toasts.push(toast),
    lastEventId: undefined,
    saveLastEventId: async (id) => {
      saved.push(id)
    },
    // Bun's `typeof fetch` also requires `preconnect`, which the SDK never calls.
    fetch: fetchStub as typeof fetch,
    sleep: abortable(10),
    ...overrides,
  })
  const eventRequests = () =>
    requests.filter((r) => r.url.endsWith('/api/events'))
  return { toasts, saved, requests, eventRequests, controller, done }
}

async function until(condition: () => boolean) {
  for (let i = 0; i < 500 && !condition(); i++) await Bun.sleep(2)
  expect(condition()).toBe(true)
}

test('resumes from the saved id and shows the missed notification', async () => {
  const run = start(
    { events: [() => openStream(notification('n7'))] },
    { lastEventId: 'n6' }
  )
  await until(() => run.toasts.length === 1)
  expect(run.eventRequests()[0]?.headers.get('Last-Event-ID')).toBe('n6')
  expect(run.requests.some((r) => r.url.includes('/notifications'))).toBe(false)
  expect(run.toasts).toEqual([
    { title: 'Token Splitwise', message: 'Title n7', variant: 'info' },
  ])
  expect(run.saved).toEqual(['n7'])
  run.controller.abort()
  await run.done
})

test('first run summarises unread notifications and resumes after the newest', async () => {
  const run = start({
    notifications: () => unreadPage(['n9', 'n8', 'n7'], 'cursor'),
    events: [() => openStream()],
  })
  await until(() => run.eventRequests().length === 1)
  const list = new URL(run.requests[0]?.url ?? '')
  expect(list.searchParams.get('unread')).toBe('true')
  expect(run.toasts).toEqual([
    {
      title: 'Token Splitwise',
      message: '3+ unread notifications',
      variant: 'info',
    },
  ])
  expect(run.saved).toEqual(['n9'])
  expect(run.eventRequests()[0]?.headers.get('Last-Event-ID')).toBe('n9')
  run.controller.abort()
  await run.done
})

test('first run with nothing unread streams live events without a toast', async () => {
  const run = start({ events: [() => openStream()] })
  await until(() => run.eventRequests().length === 1)
  expect(run.eventRequests()[0]?.headers.get('Last-Event-ID')).toBeNull()
  expect(run.toasts).toEqual([])
  run.controller.abort()
  await run.done
})

test('coalesces a burst into one toast and saves the last id', async () => {
  const burst = [notification('n1'), notification('n2'), notification('n3')]
  const run = start(
    { events: [() => openStream(...burst)] },
    { lastEventId: 'n0' }
  )
  await until(() => run.saved.length === 1)
  expect(run.toasts).toEqual([
    {
      title: 'Token Splitwise',
      message: '3 new notifications',
      variant: 'info',
    },
  ])
  expect(run.saved).toEqual(['n3'])
  run.controller.abort()
  await run.done
})

test('skips replayed notifications that were already read', async () => {
  const read = notification('n1', { read_at: '2026-12-04T11:00:00Z' })
  const run = start(
    { events: [() => openStream(read, notification('n2'))] },
    { lastEventId: 'n0' }
  )
  await until(() => run.saved.length === 1)
  expect(run.toasts.map((t) => t.message)).toEqual(['Title n2'])
  expect(run.saved).toEqual(['n2'])
  run.controller.abort()
  await run.done
})

// The burst window (500 ms) closes before the reconnect backoff (1000 ms) ends.
const scaledSleep = (ms: number, signal: AbortSignal | undefined) =>
  abortable(ms / 50)(ms, signal)

test('toasts a notification redelivered after a reconnect only once', async () => {
  const run = start(
    {
      events: [
        () => endedStream(notification('n1')),
        () => openStream(notification('n1')),
      ],
    },
    { lastEventId: 'n0', sleep: scaledSleep }
  )
  await until(() => run.saved.length === 2)
  expect(run.toasts.map((t) => t.message)).toEqual(['Title n1'])
  expect(run.saved).toEqual(['n1', 'n1'])
  run.controller.abort()
  await run.done
})

test('counts only unseen notifications in a burst', async () => {
  const run = start(
    {
      events: [
        () =>
          endedStream(
            notification('n1'),
            notification('n2'),
            notification('n1')
          ),
        () => openStream(notification('n3'), notification('n2')),
      ],
    },
    { lastEventId: 'n0', sleep: scaledSleep }
  )
  await until(() => run.saved.length === 2)
  expect(run.toasts.map((t) => t.message)).toEqual([
    '2 new notifications',
    'Title n3',
  ])
  expect(run.saved).toEqual(['n1', 'n2'])
  run.controller.abort()
  await run.done
})

test('still toasts a lower id that arrives after a higher one', async () => {
  const run = start(
    {
      events: [
        () => endedStream(notification('n2')),
        () => openStream(notification('n1')),
      ],
    },
    { lastEventId: 'n0', sleep: scaledSleep }
  )
  await until(() => run.saved.length === 2)
  expect(run.toasts.map((t) => t.message)).toEqual(['Title n2', 'Title n1'])
  expect(run.saved).toEqual(['n2', 'n1'])
  run.controller.abort()
  await run.done
})

test('shows server text only as bounded plain text', async () => {
  const hostile = notification('n1', {
    title: '\u001b[31mAlice‮ wants\n\tyour​ share\u0007',
    body: `${'x'.repeat(300)}\r\n`,
  })
  const run = start(
    { events: [() => openStream(hostile)] },
    { lastEventId: 'n0' }
  )
  await until(() => run.toasts.length === 1)
  const [toast] = run.toasts
  expect(toast?.title).toBe('[31mAlice wants your share')
  expect(toast?.message).toBe(`${'x'.repeat(199)}…`)
  run.controller.abort()
  await run.done
})

test('reports a rejected session token once and stops', async () => {
  const run = start({
    notifications: () => status(401),
    events: [() => status(401)],
  })
  await run.done
  expect(run.toasts).toHaveLength(1)
  expect(run.toasts[0]?.variant).toBe('warning')
  expect(run.toasts[0]?.message).toContain(
    'session token is invalid or expired'
  )
  expect(run.eventRequests()).toHaveLength(1)
})

test('reports a missing event stream once and stops instead of retrying', async () => {
  const run = start({ events: [() => status(404)] }, { lastEventId: 'n1' })
  await run.done
  expect(run.toasts.map((t) => t.message)).toEqual([
    'Token Splitwise notifications stopped: no event stream at http://api.test. Check TOKEN_SPLITWISE_URL.',
  ])
  expect(run.eventRequests()).toHaveLength(1)
})

test('reports a missing session token without any request', async () => {
  const run = start(
    { events: [] },
    { config: { ...CONFIG, sessionToken: undefined } }
  )
  await run.done
  expect(run.toasts).toHaveLength(1)
  expect(run.toasts[0]?.message).toContain('TOKEN_SPLITWISE_SESSION_TOKEN')
  expect(run.requests).toHaveLength(0)
})

test('starts over when the server rejects the saved id', async () => {
  const run = start(
    { events: [() => status(400), () => openStream()] },
    { lastEventId: 'stale' }
  )
  await until(() => run.eventRequests().length === 2)
  expect(run.saved).toEqual([undefined])
  expect(run.eventRequests()[1]?.headers.get('Last-Event-ID')).toBeNull()
  expect(run.toasts).toEqual([])
  run.controller.abort()
  await run.done
})

test('abort during reconnect backoff stops without another request', async () => {
  let sleeping = false
  const untilAborted = (_: number, signal: AbortSignal | undefined) => {
    sleeping = true
    return new Promise<void>((resolve) =>
      signal?.addEventListener('abort', () => resolve())
    )
  }
  const run = start(
    { events: [() => status(503)] },
    { lastEventId: 'n1', sleep: untilAborted }
  )
  await until(() => sleeping)
  run.controller.abort()
  await run.done
  expect(run.eventRequests()).toHaveLength(1)
  expect(run.toasts).toEqual([])
})
