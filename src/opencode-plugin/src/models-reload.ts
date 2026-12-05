import type { Notification } from '@token-splitwise/sdk'

export const RELOAD_DELAY_MS = 1_000

// The kinds that can add a share to GET /v1/models or take one off it.
const MODEL_KINDS: ReadonlySet<Notification['kind']> = new Set([
  'share_created',
  'share_changed',
  'share_expired',
  'share_limit_reached',
  'share_request_decided',
])

/** Calls `reload` once per burst of notifications that can change GET /v1/models. */
export function reloadOnShareNews(
  reload: () => void,
  delayMs = RELOAD_DELAY_MS
) {
  let timer: ReturnType<typeof setTimeout> | undefined
  return {
    notified(shown: readonly Notification[] = []) {
      if (!shown.some((notification) => MODEL_KINDS.has(notification.kind)))
        return
      clearTimeout(timer)
      timer = setTimeout(reload, delayMs)
    },
    stop: () => clearTimeout(timer),
  }
}
