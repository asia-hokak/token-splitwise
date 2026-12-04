import type { Notification } from '@token-splitwise/sdk'
import { expect, test } from 'bun:test'
import type { Config } from './config'
import {
  type NotifierOptions,
  type NotifierState,
  type Toast,
  startNotifier,
} from './notifier'
import { SESSION, stubFetch, waitFor } from './test-support'

const CONFIG: Config = {
  apiBaseUrl: 'http://api.test/api',
  proxyBaseUrl: 'http://api.test/v1',
  sessionToken: SESSION,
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
  routes: {
    events: Array<() => Response>
    notifications?: (request: Request) => Response
  },
  overrides: Partial<NotifierOptions> = {}
) {
  const toasts: Toast[] = []
  const states: NotifierState[] = []
  const saved: Array<string | undefined> = []
  const controller = new AbortController()
  const events = [...routes.events]
  const { fetchImpl, requests } = stubFetch((request) => {
    const path = new URL(request.url).pathname
    if (path === '/api/notifications')
      return (routes.notifications ?? (() => unreadPage([])))(request)
    const next = events.shift()
    if (path !== '/api/events' || !next)
      throw new Error(`unexpected request ${path}`)
    return next()
  })
  const done = startNotifier({
    config: CONFIG,
    signal: controller.signal,
    toast: (toast) => toasts.push(toast),
    saved: undefined,
    save: async (state) => {
      states.push(state)
      saved.push(state.lastEventId)
    },
    fetch: fetchImpl,
    sleep: abortable(10),
    ...overrides,
  })
  const eventRequests = () =>
    requests.filter((r) => r.url.endsWith('/api/events'))
  return { toasts, states, saved, requests, eventRequests, controller, done }
}

test('resumes from the saved id and shows the missed notification', async () => {
  const run = start(
    { events: [() => openStream(notification('n7'))] },
    { saved: { lastEventId: 'n6' } }
  )
  await waitFor(() => run.toasts.length === 1)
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
  await waitFor(() => run.eventRequests().length === 1)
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

test('first run with no notifications at all streams live events without a toast', async () => {
  const run = start({ events: [() => openStream()] })
  await waitFor(() => run.eventRequests().length === 1)
  expect(run.eventRequests()[0]?.headers.get('Last-Event-ID')).toBeNull()
  expect(run.toasts).toEqual([])
  run.controller.abort()
  await run.done
})

test('first run with nothing unread saves the newest notification, so the next start replays', async () => {
  const run = start({
    notifications: (request) =>
      new URL(request.url).searchParams.has('unread')
        ? unreadPage([])
        : unreadPage(['n4'], 'cursor'),
    events: [() => openStream()],
  })
  await waitFor(() => run.eventRequests().length === 1)
  const newest = new URL(run.requests[1]?.url ?? '')
  expect(newest.searchParams.get('limit')).toBe('1')
  expect(run.toasts).toEqual([])
  expect(run.saved).toEqual(['n4'])
  expect(run.eventRequests()[0]?.headers.get('Last-Event-ID')).toBe('n4')
  run.controller.abort()
  await run.done
})

test('coalesces a burst into one toast and saves the last id', async () => {
  const burst = [notification('n1'), notification('n2'), notification('n3')]
  const run = start(
    { events: [() => openStream(...burst)] },
    { saved: { lastEventId: 'n0' } }
  )
  await waitFor(() => run.saved.length === 1)
  expect(run.toasts).toEqual([
    {
      title: 'Token Splitwise',
      message: 'Title n1 (+2 more)',
      variant: 'info',
    },
  ])
  expect(run.saved).toEqual(['n3'])
  run.controller.abort()
  await run.done
})

test('counts a burst whose first title is blank', async () => {
  const burst = [notification('n1', { title: ' \u200b\n' }), notification('n2')]
  const run = start(
    { events: [() => openStream(...burst)] },
    { saved: { lastEventId: 'n0' } }
  )
  await waitFor(() => run.saved.length === 1)
  expect(run.toasts).toEqual([
    {
      title: 'Token Splitwise',
      message: '2 new notifications',
      variant: 'info',
    },
  ])
  run.controller.abort()
  await run.done
})

test('skips replayed notifications that were already read', async () => {
  const read = notification('n1', { read_at: '2026-12-04T11:00:00Z' })
  const run = start(
    { events: [() => openStream(read, notification('n2'))] },
    { saved: { lastEventId: 'n0' } }
  )
  await waitFor(() => run.saved.length === 1)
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
    { saved: { lastEventId: 'n0' }, sleep: scaledSleep }
  )
  await waitFor(() => run.saved.length === 2)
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
    { saved: { lastEventId: 'n0' }, sleep: scaledSleep }
  )
  await waitFor(() => run.saved.length === 2)
  expect(run.toasts.map((t) => t.message)).toEqual([
    'Title n1 (+1 more)',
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
    { saved: { lastEventId: 'n0' }, sleep: scaledSleep }
  )
  await waitFor(() => run.saved.length === 2)
  expect(run.toasts.map((t) => t.message)).toEqual(['Title n2', 'Title n1'])
  expect(run.saved).toEqual(['n2', 'n1'])
  run.controller.abort()
  await run.done
})

test('after a restart, toasts only what the replay adds to the previous run', async () => {
  const first = start(
    { events: [() => openStream(notification('n1'), notification('n2'))] },
    { saved: { lastEventId: 'n0' } }
  )
  await waitFor(() => first.saved.length === 1)
  first.controller.abort()
  await first.done
  expect(first.toasts.map((t) => t.message)).toEqual(['Title n1 (+1 more)'])

  const replay = [notification('n1'), notification('n2'), notification('n3')]
  const second = start(
    { events: [() => openStream(...replay)] },
    { saved: first.states.at(-1) }
  )
  await waitFor(() => second.saved.length === 1)
  expect(second.eventRequests()[0]?.headers.get('Last-Event-ID')).toBe('n2')
  expect(second.toasts.map((t) => t.message)).toEqual(['Title n3'])
  expect(second.saved).toEqual(['n3'])
  second.controller.abort()
  await second.done
})

test('never toasts a notification already counted in the start-up summary', async () => {
  const run = start({
    notifications: () => unreadPage(['n2', 'n1']),
    events: [
      () =>
        openStream(notification('n1'), notification('n2'), notification('n3')),
    ],
  })
  await waitFor(() => run.saved.at(-1) === 'n3')
  expect(run.eventRequests()[0]?.headers.get('Last-Event-ID')).toBe('n2')
  expect(run.toasts.map((t) => t.message)).toEqual([
    '2 unread notifications',
    'Title n3',
  ])
  run.controller.abort()
  await run.done
})

test.each<[string, unknown]>([
  ['not an object', 'n1'],
  ['null', null],
  ['ids not an array', { lastEventId: 'n0', seenIds: 'n1' }],
  ['ids array-like', { lastEventId: 'n0', seenIds: { length: 1, 0: 'n1' } }],
  [
    'ids not contract ids',
    { lastEventId: 'n0', seenIds: [7, null, {}, 'bad id!', 'x'.repeat(65)] },
  ],
])('ignores corrupt saved state (%s) and still toasts', async (_, saved) => {
  const run = start(
    { events: [() => openStream(notification('n1'))] },
    { saved }
  )
  await waitFor(() => run.toasts.length === 1)
  expect(run.toasts.map((t) => t.message)).toEqual(['Title n1'])
  run.controller.abort()
  await run.done
})

test('keeps the valid saved ids when others are corrupt', async () => {
  const run = start(
    { events: [() => openStream(notification('n1'), notification('n2'))] },
    { saved: { lastEventId: 'n0', seenIds: [7, 'bad id!', 'n1'] } }
  )
  await waitFor(() => run.saved.length === 1)
  expect(run.toasts.map((t) => t.message)).toEqual(['Title n2'])
  run.controller.abort()
  await run.done
})

test('bounds an oversized list of saved ids, keeping the newest', async () => {
  const seenIds = [...Array.from({ length: 10_000 }, (_, i) => `x${i}`), 'n1']
  const run = start(
    { events: [() => openStream(notification('n1'), notification('n2'))] },
    { saved: { lastEventId: 'n0', seenIds } }
  )
  await waitFor(() => run.saved.length === 1)
  expect(run.toasts.map((t) => t.message)).toEqual(['Title n2'])
  const persisted = run.states.at(-1)?.seenIds ?? []
  expect(persisted.length).toBeLessThanOrEqual(100)
  expect(persisted).toContain('n2')
  run.controller.abort()
  await run.done
})

test('shows server text only as bounded plain text', async () => {
  const hostile = notification('n1', {
    title: '\u001b[31mAlice‮ wants\n\tyour​ share\u0007',
    body: `${'x'.repeat(321)}\r\n`,
  })
  const run = start(
    { events: [() => openStream(hostile)] },
    { saved: { lastEventId: 'n0' } }
  )
  await waitFor(() => run.toasts.length === 1)
  const [toast] = run.toasts
  expect(toast?.title).toBe('[31mAlice wants your share')
  expect(toast?.message).toBe(`${'x'.repeat(319)}…`)
  run.controller.abort()
  await run.done
})

const group = 'Night Shift Platform Engineering and Infrastructure Guild EUWest'
const lender =
  'Alexandra Northwood-Lindqvist, Platform Engineering Team Lead EU'
const provider =
  'Anthropic Claude Production Workspace for the Research Team 2026'
const body = `You were removed from the group "${group}", so you can no longer use ${lender}'s share of ${provider}.`
const removed = (id: string, extra: Partial<Notification> = {}) =>
  notification(id, { title: 'Removed from group', body, ...extra })

test('shows the longest removed-from-group body whole', async () => {
  expect([group, lender, provider, body].map((s) => s.length)).toEqual([
    64, 64, 64, 266,
  ])
  const run = start(
    { events: [() => openStream(removed('n1'))] },
    { saved: { lastEventId: 'n0' } }
  )
  await waitFor(() => run.toasts.length === 1)
  expect(run.toasts[0]?.message).toBe(body)
  run.controller.abort()
  await run.done
})

test('shows the longest share-updated body whole', async () => {
  const updated = `${lender} now approves each request for ${provider}; ask for access with /borrow or on the Borrow page. The share is with the group "${group}".`
  expect(updated).toHaveLength(307)
  const run = start(
    {
      events: [
        () =>
          openStream(
            notification('n1', { title: 'Share updated', body: updated })
          ),
      ],
    },
    { saved: { lastEventId: 'n0' } }
  )
  await waitFor(() => run.toasts.length === 1)
  expect(run.toasts[0]?.message).toBe(updated)
  run.controller.abort()
  await run.done
})

async function burstToasts(...burst: Notification[]) {
  const run = start(
    { events: [() => openStream(...burst)] },
    { saved: { lastEventId: 'n0' } }
  )
  await waitFor(() => run.saved.length === 1)
  run.controller.abort()
  await run.done
  return run.toasts
}

test('shows the first body of a burst that shares one title', async () => {
  expect(await burstToasts(removed('n1'), removed('n2'))).toEqual([
    {
      title: 'Removed from group',
      message: `${body} (+1 more)`,
      variant: 'info',
    },
  ])
})

test('counts the rest of a three-notice burst that shares one title', async () => {
  const toasts = await burstToasts(
    removed('n1', { body: 'Body n1' }),
    removed('n2'),
    removed('n3')
  )
  expect(toasts).toEqual([
    {
      title: 'Removed from group',
      message: 'Body n1 (+2 more)',
      variant: 'info',
    },
  ])
})

test('names only the first title of a burst with mixed titles', async () => {
  const toasts = await burstToasts(
    notification('n1', { title: 'New share', body: 'Body n1' }),
    removed('n2')
  )
  expect(toasts).toEqual([
    {
      title: 'Token Splitwise',
      message: 'New share (+1 more)',
      variant: 'info',
    },
  ])
})

test('names the shared title when the first body is empty', async () => {
  const toasts = await burstToasts(removed('n1', { body: ' ' }), removed('n2'))
  expect(toasts).toEqual([
    {
      title: 'Token Splitwise',
      message: 'Removed from group (+1 more)',
      variant: 'info',
    },
  ])
})

test('reports a rejected session token once and stops', async () => {
  const run = start({
    notifications: () => status(401),
    events: [() => status(401)],
  })
  await run.done
  expect(run.toasts).toHaveLength(1)
  expect(run.toasts[0]?.variant).toBe('warning')
  expect(run.toasts[0]?.message).toBe(
    'Token Splitwise notifications stopped: your session expired or was revoked. Paste a new session token in /splitwise → Settings.'
  )
  expect(run.eventRequests()).toHaveLength(1)
})

test('reports a missing event stream once and stops instead of retrying', async () => {
  const run = start(
    { events: [() => status(404)] },
    { saved: { lastEventId: 'n1' } }
  )
  await run.done
  expect(run.toasts.map((t) => t.message)).toEqual([
    'Token Splitwise notifications stopped: no event stream at http://api.test. Check the server in /splitwise → Settings.',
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
  expect(run.toasts[0]?.message).toBe(
    'Token Splitwise notifications are off: paste a session token in /splitwise → Settings.'
  )
  expect(run.requests).toHaveLength(0)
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
    { saved: { lastEventId: 'n1' }, sleep: untilAborted }
  )
  await waitFor(() => sleeping)
  run.controller.abort()
  await run.done
  expect(run.eventRequests()).toHaveLength(1)
  expect(run.toasts).toEqual([])
})

test("shows a provider_credential_problem notice with the server's title and body", async () => {
  const problem = notification('n9', {
    kind: 'provider_credential_problem',
    title: 'Provider needs attention',
    body: "OpenAI's sign-in expired. Open OpenCode to renew it.",
    subject: { type: 'provider', id: 'p-codex' },
  })
  const run = start({ events: [() => openStream(problem)] })
  await waitFor(() => run.toasts.length === 1)
  run.controller.abort()
  await run.done

  expect(run.toasts).toEqual([
    {
      title: 'Provider needs attention',
      message: "OpenAI's sign-in expired. Open OpenCode to renew it.",
      variant: 'info',
    },
  ])
})
