import type { Notification } from '@token-splitwise/sdk'
import type { Config } from './config'
import { isRecord } from './format'
import { type Toast, startNotifier } from './notifier'

/** One toast for the desktop app's windows; `notify` is the id of a share request to raise attention for. */
export interface GuiToast extends Omit<Toast, 'variant'> {
  readonly seq: number
  readonly variant: Toast['variant'] | 'success' | 'error'
  readonly notify?: string
}

type Shown = Omit<GuiToast, 'seq' | 'notify'>

export type Emit = (toast: GuiToast) => Promise<unknown>

type Notified = (shown: readonly Notification[] | undefined) => void

export interface Feed {
  /** Returns the detach; the last one stops the stream. */
  attach(emit: Emit | undefined, notified?: Notified): () => void
  update(config: Config | undefined, warnings: readonly string[]): void
  /** A toast no window call is waiting for, such as a GUI flow's after it ended. */
  show(toast: Shown): void
  /** A window's read: all toasts after `after`, or the current warnings when it has none yet. */
  pull(input: unknown): { seq: number; toasts: GuiToast[] }
}

const RECENT_LIMIT = 50
const FEED = Symbol.for('token-splitwise.gui-feed')

/**
 * OpenCode 2.4.1 runs the server half's setup once per location, each from a fresh module
 * instance, so the one feed per process lives on globalThis.
 */
export function sharedFeed(fetchImpl: typeof fetch): Feed {
  const holder = globalThis as { [FEED]?: Feed }
  return (holder[FEED] ??= createFeed(fetchImpl, () => delete holder[FEED]))
}

export function createFeed(fetchImpl: typeof fetch, onIdle?: () => void): Feed {
  const emitters = new Set<{ emit: Emit | undefined; notified?: Notified }>()
  const recent: GuiToast[] = []
  let warnings: GuiToast[] = []
  const shownNotes = new Set<string>()
  // A clock start, so a window that outlived a server restart still reads the new process's toasts.
  let seq = Date.now()
  let config: Config | undefined
  let configKey: string | undefined
  let wanted = false
  let streamAccount: string | undefined
  let stream: AbortController | undefined

  const push = (toast: Shown, notify?: string) => {
    const item: GuiToast = {
      seq: ++seq,
      title: toast.title,
      message: toast.message,
      variant: toast.variant,
      ...(notify !== undefined && { notify }),
    }
    recent.push(item)
    if (recent.length > RECENT_LIMIT) recent.shift()
    if (item.variant === 'warning') warnings.push(item)
    const emit = [...emitters].at(-1)?.emit
    try {
      emit?.(item).catch(() => {})
    } catch {
      // A window that missed the event reads it with its next pull.
    }
  }

  // Only once a window asked: the TUI runs this half too, and the server allows 5 streams per user.
  const follow = () => {
    const account =
      config?.sessionToken === undefined
        ? undefined
        : `${config.apiBaseUrl} ${config.sessionToken}`
    if (!wanted || account === streamAccount) return
    stream?.abort()
    stream = undefined
    streamAccount = account
    if (config === undefined || account === undefined) return
    stream = new AbortController()
    void startNotifier({
      config,
      signal: stream.signal,
      toast: (toast, shown) => {
        push(
          toast,
          shown?.find((notification) => notification.kind === 'share_request')
            ?.id
        )
        for (const entry of emitters) entry.notified?.(shown)
      },
      saved: undefined,
      save: async () => {},
      fetch: fetchImpl,
    })
  }

  return {
    attach(emit, notified) {
      const entry = { emit, notified }
      emitters.add(entry)
      return () => {
        if (!emitters.delete(entry) || emitters.size > 0) return
        stream?.abort()
        onIdle?.()
      }
    },
    update(next, notes) {
      const key =
        next &&
        JSON.stringify([
          next.apiBaseUrl,
          next.sessionToken,
          next.proxyBaseUrl,
          next.apiKey,
        ])
      if (key !== configKey) {
        configKey = key
        shownNotes.clear()
        warnings = []
      }
      config = next
      for (const note of notes) {
        if (shownNotes.has(note)) continue
        shownNotes.add(note)
        push({
          title: 'Token Splitwise',
          message: note.charAt(0).toUpperCase() + note.slice(1),
          variant: 'warning',
        })
      }
      follow()
    },
    show: (toast) => push(toast),
    pull(input) {
      wanted = true
      follow()
      const after =
        isRecord(input) && Number.isSafeInteger(input.after)
          ? Number(input.after)
          : undefined
      return {
        seq,
        toasts:
          after === undefined
            ? [...warnings]
            : recent.filter((toast) => toast.seq > after),
      }
    },
  }
}
