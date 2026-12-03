// Resumable reader for `GET /events` built on fetch rather than EventSource, because
// EventSource cannot send an Authorization header and the plugin authenticates with a bearer
// token. Framing follows the subset of the WHATWG SSE parser that the contract needs.
import {
  ApiError,
  parseRetryAfter,
  withCredentials,
  type ClientOptions,
} from './client'
import { ID_PATTERN, parseEvent, type Event } from './events'

export interface StreamedEvent {
  /** The SSE `id` in effect when the event was dispatched: the notification id, if sent. */
  id: string | undefined
  event: Event
}

export interface StreamEventsOptions extends ClientOptions {
  /** Aborting ends the iteration normally: no error, no reconnect. */
  signal?: AbortSignal
  /** Resume after this notification id; sent as `Last-Event-ID` on the first connection. */
  lastEventId?: string
  /**
   * Called when a `data` payload is not a contract Event. The event is skipped and the stream
   * keeps going; without this callback it is skipped silently. Throwing from the callback ends
   * the stream with that error.
   */
  onInvalidEvent?: (error: TypeError) => void
  /** Waits between reconnects. Injectable for tests; must resolve early when `signal` aborts. */
  sleep?: (ms: number, signal: AbortSignal | undefined) => Promise<void>
}

const INITIAL_DELAY_MS = 1_000
const MAX_DELAY_MS = 30_000
// One Event is a notification of a few hundred characters. 1 Mi characters (at most ~2 MiB as
// UTF-16) is ample headroom, and bounds what a body that never ends a message can make us hold,
// such as a wrong baseUrl streaming a file with no newline.
export const MAX_MESSAGE_CHARS = 1 << 20

/**
 * Yields every Event from `GET /events` and reconnects until `signal` aborts or the consumer
 * stops iterating.
 * - A stream that ends, a network error, a 2xx whose Content-Type is not `text/event-stream`
 *   (a missing one included: our server always sends it), a message over `MAX_MESSAGE_CHARS`,
 *   or a non-2xx other than the ones below: reconnect with `Last-Event-ID` set to the last id
 *   seen, after 1 s doubling to at most 30 s. The delay resets once an event arrives.
 * - 429: wait `Retry-After` seconds when it is valid, else the backoff above.
 * - 400, 401 or 403: throws `ApiError`. A 400 means the server rejected the request or its
 *   `Last-Event-ID`, and resending the same header would loop; a credential will not start
 *   working on its own.
 *
 * With `Last-Event-ID` the server first replays the caller's notifications with a later id,
 * oldest first, then streams live ones.
 */
export async function* streamEvents(
  options: StreamEventsOptions
): AsyncGenerator<StreamedEvent, void, undefined> {
  const { auth, signal, onInvalidEvent, sleep = sleepUnlessAborted } = options
  const fetchEvents = options.fetch ?? globalThis.fetch
  const url = `${options.baseUrl.replace(/\/+$/, '')}/events`
  const allowedOrigin = new URL(options.baseUrl).origin
  let lastEventId = options.lastEventId ?? ''
  if (lastEventId !== '' && !ID_PATTERN.test(lastEventId)) {
    throw new TypeError('lastEventId is not a contract Id')
  }
  let failures = 0

  while (!signal?.aborted) {
    const headers = new Headers({ Accept: 'text/event-stream' })
    if (lastEventId !== '') headers.set('Last-Event-ID', lastEventId)
    const plain = new Request(url, { headers, signal, cache: 'no-store' })
    const request = auth ? await withCredentials(plain, auth, allowedOrigin) : plain

    let response: Response | undefined
    try {
      response = await fetchEvents(request)
    } catch {
      // A network failure is what reconnecting is for; abort is checked just below.
    }
    if (signal?.aborted) {
      void response?.body?.cancel().catch(ignoreCancelFailure)
      return
    }

    let delayMs = backoffDelay(failures)
    if (response?.ok && response.body && isEventStream(response)) {
      for await (const message of readMessages(response.body, signal, lastEventId)) {
        lastEventId = message.id
        if (message.data === undefined) continue
        let event: Event
        try {
          event = parseEvent(message.data)
        } catch (error) {
          // parseEvent only throws TypeError, and its message never echoes the payload.
          onInvalidEvent?.(error as TypeError)
          continue
        }
        failures = 0
        delayMs = INITIAL_DELAY_MS
        yield { id: lastEventId === '' ? undefined : lastEventId, event }
      }
    } else if (response) {
      if (response.status === 400 || response.status === 401 || response.status === 403) {
        throw ApiError.fromResponse(response, await readJsonBody(response))
      }
      void response.body?.cancel().catch(ignoreCancelFailure)
      const retryAfter =
        response.status === 429 ? parseRetryAfter(response.headers.get('Retry-After')) : undefined
      if (retryAfter !== undefined) delayMs = retryAfter * 1000
    }

    if (signal?.aborted) return
    failures += 1
    await sleep(delayMs, signal)
  }
}

/** Media type match per RFC 9110: case-insensitive, parameters such as charset allowed. */
function isEventStream(response: Response): boolean {
  const mediaType = response.headers.get('Content-Type')?.split(';')[0]
  return mediaType?.trim().toLowerCase() === 'text/event-stream'
}

function backoffDelay(failures: number): number {
  return Math.min(MAX_DELAY_MS, INITIAL_DELAY_MS * 2 ** failures)
}

interface RawMessage {
  /** The last event id after this message ('' = none). */
  id: string
  /** Undefined when the message had no `data` field: nothing to dispatch. */
  data: string | undefined
}

/**
 * Splits one connection's body into SSE messages, one per blank line. Ends quietly when the
 * body ends, the read fails, `signal` aborts, or a message outgrows `MAX_MESSAGE_CHARS`; an
 * unterminated or oversized message is dropped.
 */
async function* readMessages(
  body: ReadableStream<Uint8Array>,
  signal: AbortSignal | undefined,
  initialId: string
): AsyncGenerator<RawMessage, void, undefined> {
  const reader = body.getReader()
  const cancel = () => void reader.cancel().catch(ignoreCancelFailure)
  signal?.addEventListener('abort', cancel, { once: true })
  // `stream: true` holds back a UTF-8 sequence split across chunks; a leading BOM is dropped.
  const decoder = new TextDecoder()
  let pending = ''
  let idBuffer = initialId
  let dataLines: string[] = []
  // Characters of the current message's data, counting the joining newlines.
  let dataChars = 0
  try {
    while (true) {
      let chunk: Awaited<ReturnType<typeof reader.read>>
      try {
        chunk = await reader.read()
      } catch {
        return // The connection broke mid-stream; the caller reconnects.
      }
      pending += chunk.done ? decoder.decode() : decoder.decode(chunk.value, { stream: true })
      const { lines, rest } = splitLines(pending, chunk.done)
      pending = rest
      for (const line of lines) {
        if (line === '') {
          yield { id: idBuffer, data: dataLines.length > 0 ? dataLines.join('\n') : undefined }
          dataLines = []
          dataChars = 0
          continue
        }
        if (line.startsWith(':')) continue
        const colon = line.indexOf(':')
        const field = colon === -1 ? line : line.slice(0, colon)
        let value = colon === -1 ? '' : line.slice(colon + 1)
        if (value.startsWith(' ')) value = value.slice(1)
        if (field === 'data') {
          dataLines.push(value)
          dataChars += value.length + 1
          if (dataChars > MAX_MESSAGE_CHARS) return
        }
        // The spec ignores ids containing NUL; we also ignore any id the contract would reject
        // as `Last-Event-ID`, so a bad id cannot break resuming. Empty resets it.
        else if (field === 'id' && (value === '' || ID_PATTERN.test(value))) idBuffer = value
        // `event`, `retry` and unknown fields are ignored: the contract has one event type and
        // the reconnect delay is ours.
      }
      // `pending` is the start of the current message's next line, so it counts toward it.
      if (chunk.done || dataChars + pending.length > MAX_MESSAGE_CHARS) return
    }
  } finally {
    signal?.removeEventListener('abort', cancel)
    // Releases the connection when the consumer stops early; harmless after the body ended.
    cancel()
  }
}

/**
 * Splits off complete lines ending in CRLF, LF or CR. A trailing CR stays pending until the
 * next chunk shows whether LF follows, unless this is the end of the body.
 */
function splitLines(text: string, final: boolean): { lines: string[]; rest: string } {
  const lines: string[] = []
  let start = 0
  for (let index = 0; index < text.length; index++) {
    const char = text[index]
    if (char === '\n') {
      lines.push(text.slice(start, index))
      start = index + 1
    } else if (char === '\r') {
      if (index + 1 === text.length && !final) break
      lines.push(text.slice(start, index))
      if (text[index + 1] === '\n') index++
      start = index + 1
    }
  }
  return { lines, rest: text.slice(start) }
}

async function readJsonBody(response: Response): Promise<unknown> {
  try {
    return await response.json()
  } catch {
    return undefined // No JSON envelope; ApiError falls back to `http_<status>`.
  }
}

function ignoreCancelFailure(): void {
  // Cancelling is teardown: a body that already errored or closed has nothing left to free.
}

function sleepUnlessAborted(ms: number, signal: AbortSignal | undefined): Promise<void> {
  return new Promise((resolve) => {
    if (signal?.aborted) return resolve()
    // setTimeout fires immediately past 2^31-1 ms, so a huge Retry-After is clamped (~24.8 d).
    const timer = setTimeout(done, Math.min(ms, 2 ** 31 - 1))
    function done() {
      clearTimeout(timer)
      signal?.removeEventListener('abort', done)
      resolve()
    }
    signal?.addEventListener('abort', done, { once: true })
  })
}
