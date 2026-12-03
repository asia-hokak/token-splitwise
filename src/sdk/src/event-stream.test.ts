import { describe, expect, test } from 'bun:test'
import { ApiError, type ClientAuth } from './client'
import {
  MAX_MESSAGE_CHARS,
  type StreamEventsOptions,
  type StreamedEvent,
  streamEvents,
} from './event-stream'
import type { Notification } from './events'
import { useRedirectServers, useSpecRequest } from './test-support'

useSpecRequest()

const BASE_URL = 'http://api.test/api'
// Synthetic placeholder, not a credential.
const SESSION = 'test-session-placeholder'
const BEARER: ClientAuth = { type: 'bearer', getToken: () => SESSION }

function notification(id: string, title = `Notification ${id}`): Notification {
  return {
    id,
    kind: 'share_request',
    title,
    created_at: '2026-12-04T10:15:30Z',
  }
}

const payload = (id: string, title?: string) =>
  JSON.stringify({
    type: 'notification',
    notification: notification(id, title),
  })

const message = (id: string, title?: string) =>
  `id: ${id}\ndata: ${payload(id, title)}\n\n`

function body(chunks: Array<string | Uint8Array>, { end = true } = {}) {
  const encoder = new TextEncoder()
  let cancelled = false
  let index = 0
  const stream = new ReadableStream<Uint8Array>({
    pull(controller) {
      const chunk = chunks[index++]
      if (chunk !== undefined) {
        controller.enqueue(
          typeof chunk === 'string' ? encoder.encode(chunk) : chunk
        )
      } else if (end) {
        controller.close()
      } else {
        return new Promise<void>(() => {}) // Open connection with nothing more to say.
      }
    },
    cancel() {
      cancelled = true
    },
  })
  return { stream, isCancelled: () => cancelled }
}

const ok = (
  stream: ReadableStream<Uint8Array>,
  contentType: string | null = 'text/event-stream'
) =>
  new Response(stream, {
    status: 200,
    headers: contentType === null ? {} : { 'Content-Type': contentType },
  })

function mockFetch(responses: Array<Response | Error>) {
  const requests: Request[] = []
  const fetch = (async (request: Request) => {
    requests.push(request)
    const next = responses.shift()
    if (next === undefined)
      throw new Error('test made more connections than scripted')
    if (next instanceof Error) throw next
    return next
  }) as unknown as typeof globalThis.fetch
  return { fetch, requests }
}

function fakeSleep() {
  const delays: number[] = []
  const sleep = async (ms: number) => {
    delays.push(ms)
    if (delays.length > 20) throw new Error('runaway reconnect loop')
  }
  return { sleep, delays }
}

async function take(stream: AsyncIterable<StreamedEvent>, count: number) {
  const events: StreamedEvent[] = []
  if (count === 0) return events
  for await (const item of stream) {
    events.push(item)
    if (events.length === count) break
  }
  return events
}

function options(
  fetch: typeof globalThis.fetch,
  extra: Partial<StreamEventsOptions> = {}
): StreamEventsOptions {
  return {
    baseUrl: BASE_URL,
    auth: BEARER,
    fetch,
    sleep: fakeSleep().sleep,
    ...extra,
  }
}

describe('framing', () => {
  test('reassembles events split at every byte, including inside a UTF-8 sequence', async () => {
    const bytes = new TextEncoder().encode(
      message('n_1', 'Café ☕ 🎉') + message('n_2')
    )
    const chunks = Array.from(bytes, (byte) => Uint8Array.of(byte))
    const mock = mockFetch([ok(body(chunks).stream)])

    const events = await take(streamEvents(options(mock.fetch)), 2)

    expect(events).toEqual([
      {
        id: 'n_1',
        event: {
          type: 'notification',
          notification: notification('n_1', 'Café ☕ 🎉'),
        },
      },
      {
        id: 'n_2',
        event: { type: 'notification', notification: notification('n_2') },
      },
    ])
  })

  test('accepts CRLF and lone CR line endings, even when CRLF is split across chunks', async () => {
    const chunks = [
      `id: n_1\r\ndata: ${payload('n_1')}\r`,
      `\n\r`,
      `\nid: n_2\rdata: ${payload('n_2')}\r\r`,
    ]
    const mock = mockFetch([ok(body(chunks).stream)])
    const events = await take(streamEvents(options(mock.fetch)), 2)
    expect(events.map((item) => item.id)).toEqual(['n_1', 'n_2'])
  })

  test('a CRLF split between chunks is one line break, not a blank line', async () => {
    // Read as CR then LF, the split would end the message after half the JSON. The data is
    // split after a comma, where the joining "\n" is valid JSON whitespace.
    const json = payload('n_1')
    const cut = json.indexOf(',') + 1
    const chunks = [
      `id: n_1\r\ndata: ${json.slice(0, cut)}\r`,
      `\ndata: ${json.slice(cut)}\r\n\r\n`,
    ]
    const mock = mockFetch([ok(body(chunks).stream)])
    const invalid: TypeError[] = []
    const events = await take(
      streamEvents(
        options(mock.fetch, { onInvalidEvent: (error) => invalid.push(error) })
      ),
      1
    )
    expect(invalid).toEqual([])
    expect(events[0]?.event).toEqual({
      type: 'notification',
      notification: notification('n_1'),
    })
  })

  test('ignores comments, event, retry and unknown fields; space after the colon is optional', async () => {
    const chunks = [
      ': keep-alive\n\n',
      `:${payload('n_9')}\n`,
      'event: something\nretry: 1\nflavour: x\n',
      `id:n_1\ndata:${payload('n_1')}\n\n`,
    ]
    const mock = mockFetch([ok(body(chunks).stream)])
    const events = await take(streamEvents(options(mock.fetch)), 1)
    expect(events).toEqual([
      {
        id: 'n_1',
        event: { type: 'notification', notification: notification('n_1') },
      },
    ])
  })

  test('joins multiple data lines with a newline', async () => {
    const event = {
      type: 'notification' as const,
      notification: notification('n_1'),
    }
    const pretty = JSON.stringify(event, null, 2).split('\n')
    const chunk = `id: n_1\n${pretty.map((line) => `data: ${line}`).join('\n')}\n\n`
    const mock = mockFetch([ok(body([chunk]).stream)])
    const events = await take(streamEvents(options(mock.fetch)), 1)
    expect(events[0]?.event).toEqual(event)
  })

  test('the joining newline is really there: a string split across data lines is invalid', async () => {
    const json = payload('n_1', 'Split title')
    const cut = json.indexOf('Split ') + 'Split '.length
    const chunk = `id: n_1\ndata: ${json.slice(0, cut)}\ndata: ${json.slice(cut)}\n\n`
    const mock = mockFetch([ok(body([chunk, message('n_2')]).stream)])
    const invalid: TypeError[] = []
    const events = await take(
      streamEvents(
        options(mock.fetch, { onInvalidEvent: (error) => invalid.push(error) })
      ),
      1
    )
    // JSON forbids a raw newline inside a string, so the first payload must be rejected.
    expect(invalid).toHaveLength(1)
    expect(events.map((item) => item.id)).toEqual(['n_2'])
  })

  test('an event without an id field yields id undefined', async () => {
    const mock = mockFetch([ok(body([`data: ${payload('n_1')}\n\n`]).stream)])
    const events = await take(streamEvents(options(mock.fetch)), 1)
    expect(events[0]?.id).toBeUndefined()
  })
})

describe('malformed payloads', () => {
  test('are reported to onInvalidEvent and skipped; the stream continues', async () => {
    const chunks = ['id: n_1\ndata: {"type":\n\n', message('n_2')]
    const mock = mockFetch([ok(body(chunks).stream)])
    const invalid: TypeError[] = []

    const events = await take(
      streamEvents(
        options(mock.fetch, { onInvalidEvent: (error) => invalid.push(error) })
      ),
      1
    )

    expect(events.map((item) => item.id)).toEqual(['n_2'])
    expect(invalid).toHaveLength(1)
    expect(invalid[0]).toBeInstanceOf(TypeError)
    expect(invalid[0]?.message).toBe('Malformed event: data is not JSON')
  })

  test('are skipped without a callback', async () => {
    const chunks = [
      `data: ${JSON.stringify({ type: 'ping' })}\n\n`,
      message('n_2'),
    ]
    const mock = mockFetch([ok(body(chunks).stream)])
    const events = await take(streamEvents(options(mock.fetch)), 1)
    expect(events.map((item) => item.id)).toEqual(['n_2'])
  })

  test('a callback that throws ends the stream with its error and releases the body', async () => {
    const source = body(['data: nope\n\n'], { end: false })
    const mock = mockFetch([ok(source.stream)])
    const stop = new Error('stop')
    const stream = streamEvents(
      options(mock.fetch, {
        onInvalidEvent: () => {
          throw stop
        },
      })
    )
    await expect(take(stream, 1)).rejects.toBe(stop)
    expect(source.isCancelled()).toBe(true)
  })
})

describe('resuming', () => {
  test('reconnects after the stream ends, sending the last id seen', async () => {
    const mock = mockFetch([
      ok(body([message('n_1'), message('n_2')]).stream),
      ok(body([message('n_3')]).stream),
    ])
    const sleep = fakeSleep()

    const events = await take(
      streamEvents(options(mock.fetch, { sleep: sleep.sleep })),
      3
    )

    expect(events.map((item) => item.id)).toEqual(['n_1', 'n_2', 'n_3'])
    expect(mock.requests).toHaveLength(2)
    expect(mock.requests[0]?.headers.has('Last-Event-ID')).toBe(false)
    expect(mock.requests[1]?.headers.get('Last-Event-ID')).toBe('n_2')
    expect(sleep.delays).toEqual([1000])
  })

  test('starts from the lastEventId option', async () => {
    const mock = mockFetch([ok(body([message('n_8')]).stream)])
    await take(streamEvents(options(mock.fetch, { lastEventId: 'n_7' })), 1)
    expect(mock.requests[0]?.headers.get('Last-Event-ID')).toBe('n_7')
  })

  test('rejects a lastEventId the contract would not accept', async () => {
    const mock = mockFetch([])
    await expect(
      take(streamEvents(options(mock.fetch, { lastEventId: '../x' })), 1)
    ).rejects.toThrow(TypeError)
    expect(mock.requests).toHaveLength(0)
  })

  test('does not apply the id of an unterminated message, nor ids with NUL', async () => {
    const mock = mockFetch([
      ok(
        body([
          message('n_1'),
          'id: n_bad\u0000\n\n',
          `id: n_2\ndata: ${payload('n_2')}`,
        ]).stream
      ),
      ok(body([message('n_3')]).stream),
    ])
    const events = await take(streamEvents(options(mock.fetch)), 2)
    expect(events.map((item) => item.id)).toEqual(['n_1', 'n_3'])
    expect(mock.requests[1]?.headers.get('Last-Event-ID')).toBe('n_1')
  })

  test('an id-only message moves the resume point without yielding', async () => {
    const mock = mockFetch([
      ok(body([message('n_1'), 'id: n_5\n\n']).stream),
      ok(body([message('n_6')]).stream),
    ])
    const events = await take(streamEvents(options(mock.fetch)), 2)
    expect(events.map((item) => item.id)).toEqual(['n_1', 'n_6'])
    expect(mock.requests[1]?.headers.get('Last-Event-ID')).toBe('n_5')
  })

  test('backs off on network errors, 408 and 5xx, and resets after an event', async () => {
    const mock = mockFetch([
      new TypeError('connection refused'),
      new Response('down', { status: 503 }),
      new Response(null, { status: 408 }),
      new Response(null, { status: 500 }),
      ok(body([message('n_1')]).stream),
      new TypeError('connection reset'),
      ok(body([message('n_2')]).stream),
    ])
    const sleep = fakeSleep()

    const events = await take(
      streamEvents(options(mock.fetch, { sleep: sleep.sleep })),
      2
    )

    expect(events.map((item) => item.id)).toEqual(['n_1', 'n_2'])
    expect(sleep.delays).toEqual([1000, 2000, 4000, 8000, 1000, 2000])
    expect(mock.requests[6]?.headers.get('Last-Event-ID')).toBe('n_1')
  })

  test('caps the backoff at 30 s', async () => {
    const failures = Array.from({ length: 7 }, () => new TypeError('down'))
    const mock = mockFetch([...failures, ok(body([message('n_1')]).stream)])
    const sleep = fakeSleep()
    await take(streamEvents(options(mock.fetch, { sleep: sleep.sleep })), 1)
    expect(sleep.delays).toEqual([1000, 2000, 4000, 8000, 16000, 30000, 30000])
  })

  test('waits Retry-After on 429, and falls back to backoff when it is invalid', async () => {
    const mock = mockFetch([
      new Response(null, { status: 429, headers: { 'Retry-After': '7' } }),
      new Response(null, { status: 429, headers: { 'Retry-After': 'soon' } }),
      ok(body([message('n_1')]).stream),
    ])
    const sleep = fakeSleep()
    await take(streamEvents(options(mock.fetch, { sleep: sleep.sleep })), 1)
    expect(sleep.delays).toEqual([7000, 2000])
  })

  test('caps a 429 Retry-After at 5 minutes; a shorter one is honoured exactly', async () => {
    const mock = mockFetch([
      new Response(null, { status: 429, headers: { 'Retry-After': '86400' } }),
      new Response(null, { status: 429, headers: { 'Retry-After': '30' } }),
      ok(body([message('n_1')]).stream),
    ])
    const sleep = fakeSleep()
    await take(streamEvents(options(mock.fetch, { sleep: sleep.sleep })), 1)
    expect(sleep.delays).toEqual([300_000, 30_000])
  })

  test('a 400 for a rejected Last-Event-ID stops with ApiError and does not reconnect', async () => {
    const mock = mockFetch([
      new Response(
        JSON.stringify({
          error: { code: 'validation_failed', message: 'Bad Last-Event-ID.' },
        }),
        { status: 400, headers: { 'Content-Type': 'application/json' } }
      ),
    ])
    const sleep = fakeSleep()
    const failure = await take(
      streamEvents(
        options(mock.fetch, { lastEventId: 'n_7', sleep: sleep.sleep })
      ),
      1
    ).catch((error: unknown) => error)
    expect(failure).toBeInstanceOf(ApiError)
    expect(failure).toMatchObject({ status: 400, code: 'validation_failed' })
    expect(mock.requests).toHaveLength(1)
    expect(mock.requests[0]?.headers.get('Last-Event-ID')).toBe('n_7')
    expect(sleep.delays).toEqual([])
  })

  test.each([404, 405])(
    '%p stops with ApiError and does not reconnect',
    async (status) => {
      const mock = mockFetch([
        new Response('<html>Not here</html>', { status }),
      ])
      const sleep = fakeSleep()
      const failure = await take(
        streamEvents(options(mock.fetch, { sleep: sleep.sleep })),
        1
      ).catch((error: unknown) => error)
      expect(failure).toBeInstanceOf(ApiError)
      expect(failure).toMatchObject({ status, code: `http_${status}` })
      expect(mock.requests).toHaveLength(1)
      expect(sleep.delays).toEqual([])
    }
  )
})

describe('bounds', () => {
  test('a line with no end stops being read past the limit; resumes from the last id', async () => {
    // 4x the limit with no newline, as from a wrong baseUrl streaming a file. Cancelled means
    // reading stopped while data was left; reading it all would end the body instead.
    const filler = Array(4 * (MAX_MESSAGE_CHARS / 65_536)).fill(
      'x'.repeat(65_536)
    )
    const source = body([message('n_1'), 'id: n_big\ndata: ', ...filler])
    const mock = mockFetch([
      ok(source.stream),
      ok(body([message('n_2')]).stream),
    ])
    const sleep = fakeSleep()

    const events = await take(
      streamEvents(options(mock.fetch, { sleep: sleep.sleep })),
      2
    )

    expect(events.map((item) => item.id)).toEqual(['n_1', 'n_2'])
    expect(source.isCancelled()).toBe(true)
    expect(mock.requests[1]?.headers.get('Last-Event-ID')).toBe('n_1')
    expect(sleep.delays).toEqual([1000])
  })

  test('a line with no end trickled in small chunks is dropped in linear time', async () => {
    const filler = Array(MAX_MESSAGE_CHARS / 128 + 1).fill('x'.repeat(128))
    const source = body([message('n_1'), 'data: ', ...filler])
    const mock = mockFetch([
      ok(source.stream),
      ok(body([message('n_2')]).stream),
    ])
    const sleep = fakeSleep()

    const started = performance.now()
    const events = await take(
      streamEvents(options(mock.fetch, { sleep: sleep.sleep })),
      2
    )

    expect(performance.now() - started).toBeLessThan(3000)
    expect(events.map((item) => item.id)).toEqual(['n_1', 'n_2'])
    expect(source.isCancelled()).toBe(true)
  }, 30_000)

  test('oversized accumulated data lines drop the connection, even within one chunk', async () => {
    // Whitespace lines joined by newlines are valid JSON padding before the event.
    const padding = `data: ${' '.repeat(1023)}\n`.repeat(
      MAX_MESSAGE_CHARS / 1024 + 1
    )
    const huge = `id: n_big\n${padding}data: ${payload('n_big')}\n\n`
    const source = body([message('n_1'), huge], { end: false })
    const mock = mockFetch([
      ok(source.stream),
      ok(body([message('n_2')]).stream),
    ])
    const sleep = fakeSleep()

    const events = await take(
      streamEvents(options(mock.fetch, { sleep: sleep.sleep })),
      2
    )

    expect(events.map((item) => item.id)).toEqual(['n_1', 'n_2'])
    expect(source.isCancelled()).toBe(true)
    expect(mock.requests[1]?.headers.get('Last-Event-ID')).toBe('n_1')
    expect(sleep.delays).toEqual([1000])
  })

  test('messages just under the limit are delivered; the count restarts per message', async () => {
    const title = 'x'.repeat(MAX_MESSAGE_CHARS - 1024)
    const large = (id: string) => [
      `id: ${id}\ndata: ${payload(id, title)}`,
      '\n\n',
    ]
    const mock = mockFetch([
      ok(body([...large('n_1'), ...large('n_2')], { end: false }).stream),
    ])
    const sleep = fakeSleep()
    const events = await take(
      streamEvents(options(mock.fetch, { sleep: sleep.sleep })),
      2
    )
    expect(events.map((item) => item.event)).toEqual([
      { type: 'notification', notification: notification('n_1', title) },
      { type: 'notification', notification: notification('n_2', title) },
    ])
    expect(sleep.delays).toEqual([])
  })
})

describe('content type', () => {
  test('a 2xx that is not an event stream is cancelled and retried with backoff', async () => {
    // An SPA fallback or captive portal; the body even looks like SSE, and must not be read.
    const html = body([message('n_0')], { end: false })
    const mock = mockFetch([
      ok(html.stream, 'text/html'),
      ok(body([message('n_0')]).stream, 'text/html; charset=utf-8'),
      ok(body([message('n_1')]).stream),
    ])
    const sleep = fakeSleep()

    const events = await take(
      streamEvents(options(mock.fetch, { sleep: sleep.sleep })),
      1
    )

    expect(events.map((item) => item.id)).toEqual(['n_1'])
    expect(html.isCancelled()).toBe(true)
    expect(sleep.delays).toEqual([1000, 2000])
  })

  test('a missing Content-Type is rejected: our server always sends one', async () => {
    const mock = mockFetch([
      ok(body([message('n_0')]).stream, null),
      ok(body([message('n_1')]).stream),
    ])
    const sleep = fakeSleep()
    const events = await take(
      streamEvents(options(mock.fetch, { sleep: sleep.sleep })),
      1
    )
    expect(events.map((item) => item.id)).toEqual(['n_1'])
    expect(sleep.delays).toEqual([1000])
  })

  test.each([
    'text/event-stream; charset=utf-8',
    'TEXT/EVENT-STREAM',
    'Text/Event-Stream ;x=y',
  ])('accepts %p', async (contentType) => {
    const mock = mockFetch([ok(body([message('n_1')]).stream, contentType)])
    const sleep = fakeSleep()
    const events = await take(
      streamEvents(options(mock.fetch, { sleep: sleep.sleep })),
      1
    )
    expect(events.map((item) => item.id)).toEqual(['n_1'])
    expect(sleep.delays).toEqual([])
  })
})

describe('auth', () => {
  test('sends the bearer token and omits cookies', async () => {
    const mock = mockFetch([ok(body([message('n_1')]).stream)])
    await take(streamEvents(options(mock.fetch)), 1)
    expect(mock.requests[0]?.url).toBe('http://api.test/api/events')
    expect(mock.requests[0]?.headers.get('Authorization')).toBe(
      `Bearer ${SESSION}`
    )
    expect(mock.requests[0]?.headers.get('Accept')).toBe('text/event-stream')
    expect(mock.requests[0]?.credentials).toBe('omit')
  })

  test('cookie mode includes credentials and sends no Authorization header', async () => {
    const mock = mockFetch([ok(body([message('n_1')]).stream)])
    await take(
      streamEvents(options(mock.fetch, { auth: { type: 'cookie' } })),
      1
    )
    expect(mock.requests[0]?.credentials).toBe('include')
    expect(mock.requests[0]?.headers.has('Authorization')).toBe(false)
  })

  test.each([401, 403])(
    '%p stops with ApiError and does not reconnect',
    async (status) => {
      const mock = mockFetch([
        new Response(
          JSON.stringify({
            error: { code: 'unauthorized', message: 'Sign in.' },
          }),
          {
            status,
            headers: { 'Content-Type': 'application/json' },
          }
        ),
      ])
      const sleep = fakeSleep()
      const failure = await take(
        streamEvents(options(mock.fetch, { sleep: sleep.sleep })),
        1
      ).catch((error: unknown) => error)
      expect(failure).toBeInstanceOf(ApiError)
      expect(failure).toMatchObject({ status, code: 'unauthorized' })
      expect(mock.requests).toHaveLength(1)
      expect(sleep.delays).toEqual([])
    }
  )
})

describe('redirects', () => {
  const servers = useRedirectServers()

  test('a bearer stream refuses them and backs off without reaching the target', async () => {
    const controller = new AbortController()
    const delays: number[] = []
    const sleep = async (ms: number) => {
      delays.push(ms)
      if (delays.length === 3) controller.abort()
    }

    const events = await take(
      streamEvents({
        baseUrl: servers.baseUrl(),
        auth: BEARER,
        signal: controller.signal,
        sleep,
      }),
      1
    )

    expect(events).toEqual([])
    expect(delays).toEqual([1_000, 2_000, 4_000])
    expect(servers.seen.redirector).toEqual(Array(3).fill(`Bearer ${SESSION}`))
    expect(servers.seen.target).toEqual([])
  })
})

describe('cancellation', () => {
  test('abort ends the iteration, cancels the body and does not reconnect', async () => {
    const source = body([message('n_1')], { end: false })
    const mock = mockFetch([ok(source.stream)])
    const controller = new AbortController()
    const sleep = fakeSleep()
    const seen: StreamedEvent[] = []

    for await (const item of streamEvents(
      options(mock.fetch, { signal: controller.signal, sleep: sleep.sleep })
    )) {
      seen.push(item)
      // Abort while the reader waits on an open connection, as a UI unmount would.
      setTimeout(() => controller.abort(), 0)
    }

    expect(seen.map((item) => item.id)).toEqual(['n_1'])
    expect(source.isCancelled()).toBe(true)
    expect(mock.requests).toHaveLength(1)
    expect(sleep.delays).toEqual([])
    expect(mock.requests[0]?.signal.aborted).toBe(true)
  })

  test('abort during the reconnect wait stops without another request', async () => {
    const controller = new AbortController()
    const mock = mockFetch([new TypeError('down')])
    const sleep = async () => controller.abort()
    const events = await take(
      streamEvents(options(mock.fetch, { signal: controller.signal, sleep })),
      1
    )
    expect(events).toEqual([])
    expect(mock.requests).toHaveLength(1)
  })

  test('an already-aborted signal makes no request', async () => {
    const mock = mockFetch([])
    const events = await take(
      streamEvents(options(mock.fetch, { signal: AbortSignal.abort() })),
      1
    )
    expect(events).toEqual([])
    expect(mock.requests).toHaveLength(0)
  })

  test('breaking out of the loop cancels the body', async () => {
    const source = body([message('n_1')], { end: false })
    const mock = mockFetch([ok(source.stream)])
    await take(streamEvents(options(mock.fetch)), 1)
    expect(source.isCancelled()).toBe(true)
  })
})
