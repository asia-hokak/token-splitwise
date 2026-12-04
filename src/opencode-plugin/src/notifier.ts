import {
  ApiError,
  ID_PATTERN,
  type Notification,
  type StreamEventsOptions,
  type StreamedEvent,
  streamEvents,
  unwrap,
} from '@token-splitwise/sdk'
import { type Config, createApiClient } from './config'
import { plain } from './format'

export interface Toast {
  readonly title: string
  readonly message: string
  readonly variant: 'info' | 'warning'
}

export interface NotifierState {
  readonly lastEventId: string | undefined
  readonly seenIds: string[]
}

export interface NotifierOptions {
  readonly config: Config
  readonly signal: AbortSignal
  readonly toast: (toast: Toast, shown?: readonly Notification[]) => void
  /** As loaded from storage, so not yet validated. */
  readonly saved: unknown
  readonly save: (state: NotifierState) => Promise<void>
  readonly fetch?: typeof fetch
  readonly sleep?: StreamEventsOptions['sleep']
}

// Toasts replace each other, so notifications this close together become one toast.
const BURST_WINDOW_MS = 500
const UNREAD_LIMIT = 100
// A resume replays only 10 s before its id, so the latest 100 ids cover any realistic replay.
const SEEN_LIMIT = 100
const SUMMARY_TIMEOUT_MS = 10_000
const TITLE_CHARS = 80
const BODY_CHARS = 320
const APP = 'Token Splitwise'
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
      'Token Splitwise notifications are off: paste a session token in /splitwise → Settings.'
    )
    return
  }
  // Also ends a pending stream read when we stop on an error.
  const stop = new AbortController()
  const streamSignal = AbortSignal.any([signal, stop.signal])
  try {
    const { lastEventId, seen } = loadSaved(options.saved)
    const lastId =
      lastEventId ?? (await summariseUnread(options, streamSignal, seen))
    await deliver(options, streamSignal, lastId, seen)
  } catch (error) {
    if (!signal.aborted) reportProblem(options, problemFor(error, config))
  } finally {
    stop.abort()
  }
}

function loadSaved(saved: unknown): {
  lastEventId: string | undefined
  seen: Set<string>
} {
  const seen = new Set<string>()
  if (typeof saved !== 'object' || saved === null)
    return { lastEventId: undefined, seen }
  const seenIds: unknown[] =
    'seenIds' in saved && Array.isArray(saved.seenIds)
      ? saved.seenIds.slice(-SEEN_LIMIT)
      : []
  for (const id of seenIds) {
    const valid = validId(id)
    if (valid !== undefined) remember(seen, valid)
  }
  const lastEventId =
    'lastEventId' in saved ? validId(saved.lastEventId) : undefined
  if (lastEventId !== undefined) remember(seen, lastEventId)
  return { lastEventId, seen }
}

async function summariseUnread(
  options: NotifierOptions,
  signal: AbortSignal,
  seen: Set<string>
): Promise<string | undefined> {
  const page = await listNotifications(options, signal, {
    unread: true,
    limit: UNREAD_LIMIT,
  })
  const items = page?.items
  if (page === undefined || !Array.isArray(items) || signal.aborted)
    return undefined
  if (items.length === 0) {
    // So the next start replays what arrives while OpenCode is closed.
    const newest = await listNotifications(options, signal, { limit: 1 })
    const anchor = Array.isArray(newest?.items)
      ? idOf(newest.items[0])
      : undefined
    if (anchor !== undefined && !signal.aborted)
      await save(options, anchor, seen)
    return anchor
  }
  const count = `${items.length}${page.next_cursor ? '+' : ''}`
  options.toast({
    title: APP,
    message: `${count} unread notification${count === '1' ? '' : 's'}`,
    variant: 'info',
  })
  const ids = items.map(idOf)
  const anchor = ids[0]
  // Oldest first, so the newest are the last to be evicted.
  for (const id of ids.reverse()) if (id !== undefined) remember(seen, id)
  if (anchor !== undefined) await save(options, anchor, seen)
  return anchor
}

async function listNotifications(
  options: NotifierOptions,
  signal: AbortSignal,
  query: { readonly unread?: boolean; readonly limit: number }
): Promise<{ items?: unknown; next_cursor?: string | null } | undefined> {
  try {
    return await unwrap(
      createApiClient(options.config, options.fetch).GET('/notifications', {
        params: { query },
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
}

async function deliver(
  options: NotifierOptions,
  signal: AbortSignal,
  lastEventId: string | undefined,
  seen: Set<string>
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
    await present(options, burst, seen)
  }
}

async function present(
  options: NotifierOptions,
  burst: StreamedEvent[],
  seen: Set<string>
): Promise<void> {
  // A replayed notification may already have been read elsewhere, e.g. in the dashboard.
  const unread = burst
    .map((item) => item.event.notification)
    .filter(
      (notification) =>
        notification.read_at === undefined && remember(seen, notification.id)
    )
  const [first] = unread
  if (unread.length > 1) {
    options.toast(burstToast(unread), unread)
  } else if (first) {
    options.toast(notificationToast(first), unread)
  }
  // The last id received, not the highest: a lower id may still be on its way.
  const lastId = burst.at(-1)?.id
  if (lastId !== undefined) await save(options, lastId, seen)
}

function save(
  options: NotifierOptions,
  lastEventId: string | undefined,
  seen: Set<string>
): Promise<void> {
  return options.save({ lastEventId, seenIds: [...seen] })
}

/** Returns whether `id` is new. */
function remember(seen: Set<string>, id: string): boolean {
  if (seen.has(id)) return false
  seen.add(id)
  if (seen.size > SEEN_LIMIT) {
    const [oldest] = seen
    if (oldest !== undefined) seen.delete(oldest)
  }
  return true
}

function burstToast(burst: readonly Notification[]): Toast {
  const [first] = burst
  const title = plain(first?.title, '', TITLE_CHARS)
  const body = plain(first?.body, '', BODY_CHARS)
  const more = `(+${burst.length - 1} more)`
  if (title === '')
    return {
      title: APP,
      message: `${burst.length} new notifications`,
      variant: 'info',
    }
  const shared = burst.every((n) => plain(n.title, '', TITLE_CHARS) === title)
  return shared && body !== ''
    ? { title, message: `${body} ${more}`, variant: 'info' }
    : { title: APP, message: `${title} ${more}`, variant: 'info' }
}

export function notificationText(notification: Notification): {
  title: string
  body: string
} {
  return {
    title: plain(notification.title, 'New notification', TITLE_CHARS),
    body: plain(notification.body, '', BODY_CHARS),
  }
}

function notificationToast(notification: Notification): Toast {
  const { title, body } = notificationText(notification)
  return body === ''
    ? { title: APP, message: title, variant: 'info' }
    : { title, message: body, variant: 'info' }
}

// The origin is safe to show: loadConfig refuses URLs with credentials, a path or a query.
function problemFor(error: unknown, config: Config): string {
  if (!(error instanceof ApiError)) {
    return 'Token Splitwise notifications stopped after an unexpected error. Restart OpenCode to retry.'
  }
  if (error.status === 401 || error.status === 403) {
    return 'Token Splitwise notifications stopped: your session expired or was revoked. Paste a new session token in /splitwise → Settings.'
  }
  if (error.status === 404 || error.status === 405) {
    return `Token Splitwise notifications stopped: no event stream at ${new URL(config.apiBaseUrl).origin}. Check the server in /splitwise → Settings.`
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

function idOf(item: unknown): string | undefined {
  return typeof item === 'object' && item !== null && 'id' in item
    ? validId(item.id)
    : undefined
}

function validId(id: unknown): string | undefined {
  return typeof id === 'string' && ID_PATTERN.test(id) ? id : undefined
}

function delay(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms))
}
