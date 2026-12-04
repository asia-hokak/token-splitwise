export type NotifyOptions = {
  title: string
  description?: string
  variant?: 'default' | 'success' | 'warning' | 'error'
  duration?: number
}

type Notifier = (options: NotifyOptions) => void

let notifier: Notifier = () => {}

// lib/ stays free of UI: the shell hands in the toast it renders.
export function setNotifier(next: Notifier) {
  notifier = next
}

export function notify(options: NotifyOptions) {
  notifier(options)
}
