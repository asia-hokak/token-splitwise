// fetch, not EventSource: EventSource cannot send the plugin's Authorization header.
import {
  ApiError,
  type ClientOptions,
  parseRetryAfter,
  withCredentials,
} from './client'
import { type Event, ID_PATTERN, parseEvent } from './events'

export interface StreamedEvent {
  /** The SSE `id` in effect at dispatch; it may come from an earlier message. */
  id: string | undefined
  event: Event
}

export interface StreamEventsOptions extends ClientOptions {
  /** Aborting ends the iteration normally: no error, no reconnect. */
  signal?: AbortSignal
  lastEventId?: string
  /** Sees each payload that is not a contract Event; it is skipped. Throwing ends the stream. */
  onInvalidEvent?: (error: TypeError) => void
  /** Must resolve early when `signal` aborts. */
  sleep?: (ms: number, signal: AbortSignal | undefined) => Promise<void>
}

const INITIAL_DELAY_MS = 1_000
const MAX_DELAY_MS = 30_000
// A proxy's day-long Retry-After would otherwise silence notifications for that day.
const MAX_RETRY_AFTER_MS = 300_000
// An Event is a few hundred chars; this bounds memory if a wrong baseUrl streams a whole file.
export const MAX_MESSAGE_CHARS = 1 << 20

/**
 * Reconnects with backoff (429: `Retry-After`), resuming from the last id seen. Throws
 * `ApiError` on any 4xx but 408 and 429: resending the same request would fail the same way.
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
    const request = auth
      ? await withCredentials(plain, auth, allowedOrigin)
      : plain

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
      for await (const message of readMessages(
        response.body,
        signal,
        lastEventId
      )) {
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
      const { status } = response
      if (status >= 400 && status < 500 && status !== 408 && status !== 429) {
        throw ApiError.fromResponse(response, await readJsonBody(response))
      }
      void response.body?.cancel().catch(ignoreCancelFailure)
      const retryAfter =
        status === 429
          ? parseRetryAfter(response.headers.get('Retry-After'))
          : undefined
      if (retryAfter !== undefined) {
        delayMs = Math.min(MAX_RETRY_AFTER_MS, retryAfter * 1000)
      }
    }

    if (signal?.aborted) return
    failures += 1
    await sleep(delayMs, signal)
  }
}

function isEventStream(response: Response): boolean {
  const mediaType = response.headers.get('Content-Type')?.split(';')[0]
  return mediaType?.trim().toLowerCase() === 'text/event-stream'
}

function backoffDelay(failures: number): number {
  return Math.min(MAX_DELAY_MS, INITIAL_DELAY_MS * 2 ** failures)
}

interface RawMessage {
  /** '' = none. */
  id: string
  /** Undefined: no `data` field, nothing to dispatch. */
  data: string | undefined
}

/** Ends quietly on body end, read failure, abort or oversize, dropping a partial message. */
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
  // Counts the joining newlines too.
  let dataChars = 0
  try {
    while (true) {
      let chunk: Awaited<ReturnType<typeof reader.read>>
      try {
        chunk = await reader.read()
      } catch {
        return // The connection broke mid-stream; the caller reconnects.
      }
      // `pending` has no line break but a held-back CR; rescanning it is quadratic on a long line.
      const scanFrom = Math.max(0, pending.length - 1)
      pending += chunk.done
        ? decoder.decode()
        : decoder.decode(chunk.value, { stream: true })
      const { lines, rest } = splitLines(pending, scanFrom, chunk.done)
      pending = rest
      for (const line of lines) {
        if (line === '') {
          yield {
            id: idBuffer,
            data: dataLines.length > 0 ? dataLines.join('\n') : undefined,
          }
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
        // Skip ids the contract would reject as `Last-Event-ID`, so one cannot break resuming.
        else if (field === 'id' && (value === '' || ID_PATTERN.test(value)))
          idBuffer = value
        // `event` and `retry` are ignored: one event type, and the reconnect delay is ours.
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

/** A trailing CR waits for the next chunk, which may start with its LF. */
function splitLines(
  text: string,
  scanFrom: number,
  final: boolean
): { lines: string[]; rest: string } {
  const lines: string[] = []
  let start = 0
  for (let index = scanFrom; index < text.length; index++) {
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

function sleepUnlessAborted(
  ms: number,
  signal: AbortSignal | undefined
): Promise<void> {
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
