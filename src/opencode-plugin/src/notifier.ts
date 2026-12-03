import {
  ApiError,
  type Notification,
  type StreamEventsOptions,
  type StreamedEvent,
  streamEvents,
  unwrap,
} from '@token-splitwise/sdk'
import { type Config, createApiClient } from './config'

export interface Toast {
  readonly title: string
  readonly message: string
  readonly variant: 'info' | 'warning'
}

export interface NotifierOptions {
  readonly config: Config
  readonly signal: AbortSignal
  readonly toast: (toast: Toast) => void
  /** As loaded from storage, so not yet validated. */
  readonly lastEventId: unknown
  /** `undefined` clears the saved id. */
  readonly saveLastEventId: (id: string | undefined) => Promise<void>
  readonly fetch?: typeof fetch
  readonly sleep?: StreamEventsOptions['sleep']
}

// Toasts replace each other, so notifications this close together become one toast.
const BURST_WINDOW_MS = 500
const UNREAD_LIMIT = 100
const SUMMARY_TIMEOUT_MS = 10_000
const TITLE_CHARS = 80
const MESSAGE_CHARS = 200
const APP = 'Token Splitwise'
// The contract's Id. The SDK validates with the same pattern but does not export it.
const ID = /^[0-9A-Za-z_-]{1,64}$/
const WINDOW_CLOSED = Symbol('window closed')

/**
 * Resumes from `lastEventId`, so notifications missed while offline are shown; without one it
 * summarises unread notifications instead of replaying history. Never marks anything read.
 * Resolves on abort or after one problem toast; never rejects.
 */
export async function startNotifier(options: NotifierOptions): Promise<void> {
  const { config, signal } = options
  if (config.sessionToken === undefined) {
    reportProblem(
      options,
      'Token Splitwise notifications are off: set TOKEN_SPLITWISE_SESSION_TOKEN to a session token from the dashboard.'
    )
    return
  }
  // Also ends a pending stream read when we stop on an error.
  const stop = new AbortController()
  const streamSignal = AbortSignal.any([signal, stop.signal])
  try {
    const lastId =
      validId(options.lastEventId) ??
      (await summariseUnread(options, streamSignal))
    try {
      await deliver(options, streamSignal, lastId)
    } catch (error) {
      const rejectedId =
        lastId !== undefined &&
        error instanceof ApiError &&
        error.status === 400
      if (!rejectedId) throw error
      // The server rejected the saved id: start over rather than fail on every launch.
      await options.saveLastEventId(undefined)
      await deliver(
        options,
        streamSignal,
        await summariseUnread(options, streamSignal)
      )
    }
  } catch (error) {
    if (!signal.aborted) reportProblem(options, problemFor(error, config))
  } finally {
    stop.abort()
  }
}

async function summariseUnread(
  options: NotifierOptions,
  signal: AbortSignal
): Promise<string | undefined> {
  let page: { items?: unknown; next_cursor?: string | null }
  try {
    page = await unwrap(
      createApiClient(options.config, options.fetch).GET('/notifications', {
        params: { query: { unread: true, limit: UNREAD_LIMIT } },
        signal: AbortSignal.any([
          signal,
          AbortSignal.timeout(SUMMARY_TIMEOUT_MS),
        ]),
      })
    )
  } catch {
    // Only a convenience: the stream reports a bad token or URL itself.
    return undefined
  }
  const { items } = page
  if (!Array.isArray(items) || items.length === 0 || signal.aborted)
    return undefined
  const count = `${items.length}${page.next_cursor ? '+' : ''}`
  options.toast({
    title: APP,
    message: `${count} unread notification${count === '1' ? '' : 's'}`,
    variant: 'info',
  })
  const newest: unknown = items[0]
  const anchor =
    typeof newest === 'object' && newest !== null && 'id' in newest
      ? validId(newest.id)
      : undefined
  if (anchor !== undefined) await options.saveLastEventId(anchor)
  return anchor
}

async function deliver(
  options: NotifierOptions,
  signal: AbortSignal,
  lastEventId: string | undefined
): Promise<void> {
  const sleep = options.sleep ?? delay
  const events = streamEvents({
    baseUrl: options.config.apiBaseUrl,
    auth: { type: 'bearer', getToken: () => options.config.sessionToken },
    signal,
    ...(lastEventId === undefined ? {} : { lastEventId }),
    ...(options.fetch ? { fetch: options.fetch } : {}),
    ...(options.sleep ? { sleep: options.sleep } : {}),
  })
  let next = events.next()
  // An ended stream leaves `next` settled as done, so the outer await sees it right away.
  for (let first = await next; !first.done; first = await next) {
    const burst = [first.value]
    next = events.next()
    const window = sleep(BURST_WINDOW_MS, signal).then(
      (): typeof WINDOW_CLOSED => WINDOW_CLOSED
    )
    for (
      let result = await Promise.race([next, window]);
      result !== WINDOW_CLOSED && !result.done;
      result = await Promise.race([next, window])
    ) {
      burst.push(result.value)
      next = events.next()
    }
    // Unshown events are not saved, so they are replayed next time.
    if (options.signal.aborted) return
    await present(options, burst)
  }
}

async function present(
  options: NotifierOptions,
  burst: StreamedEvent[]
): Promise<void> {
  // A replayed notification may already have been read elsewhere, e.g. in the dashboard.
  const unread = burst
    .map((item) => item.event.notification)
    .filter((notification) => notification.read_at === undefined)
  const [first] = unread
  if (unread.length > 1) {
    options.toast({
      title: APP,
      message: `${unread.length} new notifications`,
      variant: 'info',
    })
  } else if (first) {
    options.toast(notificationToast(first))
  }
  const lastId = burst.at(-1)?.id
  if (lastId !== undefined) await options.saveLastEventId(lastId)
}

function notificationToast(notification: Notification): Toast {
  const title = plainText(notification.title, TITLE_CHARS) || 'New notification'
  const body = plainText(notification.body ?? '', MESSAGE_CHARS)
  return body === ''
    ? { title: APP, message: title, variant: 'info' }
    : { title, message: body, variant: 'info' }
}

// Server text reaches the terminal: drop control, format (bidi, zero-width) and lone surrogate
// characters so it cannot move the cursor, restyle or reorder what is shown.
function plainText(text: string, maxChars: number): string {
  const chars = Array.from(
    text
      .replace(/[\p{Cf}\p{Cs}]/gu, '')
      .replace(/[\p{Cc}\s]+/gu, ' ')
      .trim()
  )
  return chars.length <= maxChars
    ? chars.join('')
    : `${chars.slice(0, maxChars - 1).join('')}…`
}

// The origin is safe to show: loadConfig refuses URLs with credentials, a path or a query.
function problemFor(error: unknown, config: Config): string {
  if (!(error instanceof ApiError)) {
    return 'Token Splitwise notifications stopped after an unexpected error. Restart OpenCode to retry.'
  }
  if (error.status === 401 || error.status === 403) {
    return 'Token Splitwise notifications stopped: the session token is invalid or expired. Set TOKEN_SPLITWISE_SESSION_TOKEN to a current session token and restart OpenCode.'
  }
  if (error.status === 404 || error.status === 405) {
    return `Token Splitwise notifications stopped: no event stream at ${new URL(config.apiBaseUrl).origin}. Check TOKEN_SPLITWISE_URL.`
  }
  return `Token Splitwise notifications stopped (HTTP ${error.status}). Restart OpenCode to retry.`
}

function reportProblem(options: NotifierOptions, message: string): void {
  try {
    options.toast({ title: APP, message, variant: 'warning' })
  } catch {
    // A failing toast leaves no channel to report on, and must not reject into OpenCode.
  }
}

function validId(id: unknown): string | undefined {
  return typeof id === 'string' && ID.test(id) ? id : undefined
}

function delay(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms))
}
