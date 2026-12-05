import type { Notification } from '@token-splitwise/sdk'
import { afterEach, expect, test } from 'bun:test'
import type { Config } from './config'
import { type Feed, type GuiToast, createFeed, sharedFeed } from './gui-feed'
import { KEY, SESSION, stubFetch, waitFor } from './test-support'

const CONFIG: Config = {
  apiBaseUrl: 'http://api.test/api',
  proxyBaseUrl: 'http://api.test/v1',
  sessionToken: SESSION,
  apiKey: KEY,
}

const notification = (
  id: string,
  kind: Notification['kind'] = 'share_created'
): Notification => ({
  id,
  kind,
  title: `Title ${id}`,
  body: `Body ${id}`,
  created_at: '2026-12-04T10:15:30Z',
})

const message = (item: Notification) =>
  `id: ${item.id}\ndata: ${JSON.stringify({ type: 'notification', notification: item })}\n\n`

/** Sends each batch as one chunk, the next batch once `release` is called; then stays open. */
function openStream(...batches: Notification[][]) {
  const encoder = new TextEncoder()
  let gate = Promise.resolve()
  let release = () => {}
  return {
    release: () => release(),
    response: () =>
      new Response(
        new ReadableStream<Uint8Array>({
          async pull(controller) {
            const batch = batches.shift()
            if (!batch) return new Promise<void>(() => {})
            await gate
            gate = new Promise<void>((resolve) => (release = resolve))
            controller.enqueue(encoder.encode(batch.map(message).join('')))
          },
        }),
        { headers: { 'Content-Type': 'text/event-stream' } }
      ),
  }
}

const detaches: (() => void)[] = []
afterEach(() => detaches.splice(0).forEach((detach) => detach()))

function harness(events: Array<() => Response> = []) {
  const queue = [...events]
  const { fetchImpl, requests } = stubFetch((request) => {
    const path = new URL(request.url).pathname
    if (path === '/api/notifications')
      return Response.json({ items: [], next_cursor: null })
    const next = queue.shift()
    if (path !== '/api/events' || !next)
      throw new Error(`unexpected request ${path}`)
    return next()
  })
  const emitted: GuiToast[] = []
  const feed = createFeed(fetchImpl)
  detaches.push(feed.attach(async (toast) => void emitted.push(toast)))
  const streams = () =>
    requests.filter((request) => request.url.endsWith('/api/events'))
  return { feed, emitted, requests, streams }
}

const after = (feed: Feed, seq: number) => feed.pull({ after: seq }).toasts

test('opens no stream until a window pulls, then one for every setup', async () => {
  const stream = openStream()
  const { feed, requests, streams } = harness([stream.response])
  detaches.push(
    feed.attach(async () => {}),
    feed.attach(undefined)
  )

  feed.update(CONFIG, [])
  feed.update(CONFIG, [])
  await Bun.sleep(20)
  expect(requests).toHaveLength(0)

  feed.pull({})
  feed.pull({})
  feed.update(CONFIG, [])
  await waitFor(() => streams().length === 1)
  await Bun.sleep(20)
  expect(streams()).toHaveLength(1)
  expect(streams()[0]?.headers.get('Authorization')).toBe(`Bearer ${SESSION}`)
})

test('opens no stream and shows nothing without a session token', async () => {
  const { feed, requests, emitted } = harness()
  feed.update({ ...CONFIG, sessionToken: undefined }, [])
  feed.pull({})
  await Bun.sleep(20)

  expect(requests).toHaveLength(0)
  expect(emitted).toEqual([])
})

test('queues and emits a share request with the id to raise attention for', async () => {
  const stream = openStream([notification('n1', 'share_request')])
  const { feed, emitted } = harness([stream.response])
  feed.update(CONFIG, [])
  const { seq } = feed.pull({})

  await waitFor(() => emitted.length === 1)
  expect(emitted).toEqual([
    {
      seq: seq + 1,
      title: 'Title n1',
      message: 'Body n1',
      variant: 'info',
      notify: 'n1',
    },
  ])
  expect(after(feed, seq)).toEqual(emitted)
  expect(after(feed, seq + 1)).toEqual([])
})

test('coalesces a burst like the TUI, deduplicates a replay, and notifies for its share request', async () => {
  const stream = openStream(
    [notification('n1'), notification('n2', 'share_request')],
    [notification('n2', 'share_request')]
  )
  const { feed, emitted } = harness([stream.response])
  feed.update(CONFIG, [])
  feed.pull({})

  await waitFor(() => emitted.length === 1)
  stream.release()
  await Bun.sleep(700)
  expect(emitted).toEqual([
    expect.objectContaining({
      title: 'Token Splitwise',
      message: 'Title n1 (+1 more)',
      variant: 'info',
      notify: 'n2',
    }),
  ])
})

test('an expired session gives one warning and no reconnect', async () => {
  const { feed, emitted, streams } = harness([
    () =>
      Response.json({ error: { code: 'x', message: 'x' } }, { status: 401 }),
  ])
  feed.update(CONFIG, [])
  feed.pull({})

  await waitFor(() => emitted.length === 1)
  expect(emitted[0]).toMatchObject({
    variant: 'warning',
    message: expect.stringContaining('session expired or was revoked'),
  })
  feed.update(CONFIG, [])
  feed.pull({})
  await Bun.sleep(50)
  expect(streams()).toHaveLength(1)
  expect(emitted).toHaveLength(1)
  expect(feed.pull({}).toasts).toEqual(emitted)
})

test('a new session token restarts the stream with it', async () => {
  const first = openStream()
  const second = openStream()
  const { feed, streams } = harness([first.response, second.response])
  feed.update(CONFIG, [])
  feed.pull({})
  await waitFor(() => streams().length === 1)

  feed.update({ ...CONFIG, sessionToken: `${SESSION}-2` }, [])
  await waitFor(() => streams().length === 2)
  expect(streams()[0]?.signal.aborted).toBe(true)
  expect(streams()[1]?.headers.get('Authorization')).toBe(`Bearer ${SESSION}-2`)
})

test('shows a config warning once, a changed one again, and the same one after a config change', () => {
  const { feed, emitted } = harness()
  feed.update(CONFIG, ['no API key is set'])
  feed.update(CONFIG, ['no API key is set'])
  feed.update(CONFIG, [])
  feed.update(CONFIG, ['no API key is set'])
  expect(emitted.map((toast) => toast.message)).toEqual(['No API key is set'])

  feed.update(CONFIG, ['GET /v1/models returned HTTP 401'])
  feed.update({ ...CONFIG, apiKey: `${KEY}x` }, ['no API key is set'])
  expect(emitted.map((toast) => [toast.variant, toast.message])).toEqual([
    ['warning', 'No API key is set'],
    ['warning', 'GET /v1/models returned HTTP 401'],
    ['warning', 'No API key is set'],
  ])
})

test("a window's first pull reads the warnings of the current config only", () => {
  const { feed } = harness()
  feed.update(CONFIG, ['old problem'])
  feed.update({ ...CONFIG, apiKey: undefined }, ['no API key is set'])

  const first = feed.pull({})
  expect(first.toasts.map((toast) => toast.message)).toEqual([
    'No API key is set',
  ])
  expect(first.seq).toBe(first.toasts[0]?.seq ?? 0)
  expect(feed.pull({ after: 'x' }).toasts).toHaveLength(1)
  expect(after(feed, 0)).toHaveLength(2)
})

test('keeps the latest 50 toasts', () => {
  const { feed } = harness()
  const notes = Array.from({ length: 60 }, (_, index) => `problem ${index}`)
  feed.update(CONFIG, notes)
  const kept = after(feed, 0)
  expect(kept).toHaveLength(50)
  expect(kept[0]?.message).toBe('Problem 10')
})

test('the last detach stops the stream', async () => {
  const stream = openStream()
  const { feed, streams } = harness([stream.response])
  const detach = feed.attach(async () => {})
  feed.update(CONFIG, [])
  feed.pull({})
  await waitFor(() => streams().length === 1)

  detach()
  expect(streams()[0]?.signal.aborted).toBe(false)
  detaches.splice(0).forEach((last) => last())
  expect(streams()[0]?.signal.aborted).toBe(true)
})

test('a failing emitter does not stop the queue', () => {
  const { fetchImpl } = stubFetch(() => new Response(null, { status: 500 }))
  const feed = createFeed(fetchImpl)
  detaches.push(
    feed.attach(() => {
      throw new Error('gone')
    })
  )
  feed.update(CONFIG, ['a', 'b'])
  expect(after(feed, 0).map((toast) => toast.message)).toEqual(['A', 'B'])
})

test('every setup in a process shares one feed until the last detaches', () => {
  const { fetchImpl } = stubFetch(() => new Response(null, { status: 500 }))
  const feed = sharedFeed(fetchImpl)
  expect(sharedFeed(fetchImpl)).toBe(feed)
  const detach = feed.attach(undefined)
  detach()
  const next = sharedFeed(fetchImpl)
  expect(next).not.toBe(feed)
  next.attach(undefined)()
})

test("gives every setup the stream's notifications", async () => {
  const stream = openStream([notification('n1', 'share_changed')])
  const { feed } = harness([stream.response])
  const seen: (readonly Notification[] | undefined)[] = []
  detaches.push(feed.attach(undefined, (shown) => seen.push(shown)))

  feed.update(CONFIG, [])
  feed.pull({})

  await waitFor(() => seen.length === 1)
  expect(seen[0]?.map((item) => item.kind)).toEqual(['share_changed'])
})
