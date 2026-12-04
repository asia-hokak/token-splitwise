export type NotifyOptions = {
  title: string
  description?: string
  variant?: 'default' | 'success' | 'warning' | 'error'
  duration?: number
}

type Notifier = (options: NotifyOptions) => void

const MAX_PENDING = 10

let notifier: Notifier | undefined
// A startup error must still reach the user, so toasts wait for the shell.
let pending: NotifyOptions[] = []

// lib/ stays free of UI: the shell hands in the toast it renders.
export function setNotifier(next: Notifier) {
  notifier = next
  const queued = pending
  pending = []
  for (const options of queued) next(options)
}

export function notify(options: NotifyOptions) {
  if (notifier) return notifier(options)
  pending.push(options)
  if (pending.length > MAX_PENDING) pending.shift()
}
