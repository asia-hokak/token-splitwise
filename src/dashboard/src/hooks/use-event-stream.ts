import { useEffect, useRef } from 'react'
import { useQueryClient } from '@tanstack/react-query'
import { type components, parseEvent } from '@token-splitwise/sdk'
import { toast } from 'sonner'
import { apiBaseUrl, isUnauthorized } from '@/lib/api'
import { meQueryOptions } from '@/lib/session'

type NotificationKind = components['schemas']['NotificationKind']

const shareQueries = ['shares', 'borrow']

const affectedQueries: Record<NotificationKind, string[]> = {
  friend_request: ['friend-requests', 'friends'],
  friend_request_accepted: ['friends', 'borrow'],
  password_changed: [],
  share_request: ['share-requests'],
  share_request_decided: ['share-requests', ...shareQueries],
  share_created: shareQueries,
  // A group removal changes group lists; an unfriend ("Share revoked") changes friends.
  share_changed: [...shareQueries, 'groups', 'friends'],
  share_limit_near: shareQueries,
  share_limit_reached: shareQueries,
  share_expired: shareQueries,
  provider_credential_problem: [],
  settlement_proposed: ['settlements'],
  settlement_decided: ['settlements', 'balances', 'expenses', 'friends'],
}

const everyAffectedQuery = [
  'notifications',
  ...new Set(Object.values(affectedQueries).flat()),
]

const MAX_RECONNECT_DELAY_MS = 30_000
// The server caps streams per user, and a refused EventSource cannot see why.
const REFUSALS_BEFORE_WARNING = 3
export const SEEN_IDS_CAP = 500

// Delivery is at least once and up to 10 s out of id order, so a repeat is
// recognised by id, never by comparing against the last id seen.
function isFirstDelivery(seen: Set<string>, id: string) {
  if (seen.has(id)) return false
  seen.add(id)
  if (seen.size > SEEN_IDS_CAP) {
    for (const oldest of seen) {
      seen.delete(oldest)
      break
    }
  }
  return true
}

export function useEventStream() {
  const queryClient = useQueryClient()
  // Both outlive reconnects; the shell unmounts on sign-out, which resets them.
  const seenIds = useRef(new Set<string>())
  // Last received, not highest, matching the Last-Event-ID a browser resends.
  const lastEventId = useRef<string | undefined>(undefined)

  useEffect(() => {
    const seen = seenIds.current
    // Every browser has EventSource; the happy-dom test environment does not.
    if (typeof EventSource === 'undefined') return
    const withCredentials =
      new URL(apiBaseUrl).origin !== window.location.origin
    let source: EventSource | undefined
    let timer: ReturnType<typeof setTimeout> | undefined
    let failures = 0
    let warned = false
    let disposed = false

    const invalidate = (key: string) =>
      void queryClient.invalidateQueries({ queryKey: [key] })

    const connect = () => {
      // A new EventSource cannot send Last-Event-ID, so it resumes by query.
      const resume = lastEventId.current
      const url = resume
        ? `${apiBaseUrl}/events?last_event_id=${encodeURIComponent(resume)}`
        : `${apiBaseUrl}/events`
      const current = new EventSource(url, { withCredentials })
      source = current

      current.onopen = () => {
        // The replay covers notifications; refetching also covers a stream
        // that had received none, and whatever else changed while it was down.
        if (failures > 0) everyAffectedQuery.forEach(invalidate)
        failures = 0
      }

      current.onmessage = (message: MessageEvent<string>) => {
        let notification
        try {
          notification = parseEvent(message.data).notification
        } catch {
          return
        }
        lastEventId.current = notification.id
        if (!isFirstDelivery(seen, notification.id)) return
        invalidate('notifications')
        affectedQueries[notification.kind].forEach(invalidate)
        toast(notification.title, {
          description: notification.body,
          duration: 10_000,
        })
      }

      current.onerror = () => {
        // While CONNECTING the browser retries by itself and resends
        // Last-Event-ID; CLOSED means it gave up on a non-200 response.
        if (current.readyState !== EventSource.CLOSED) return
        void reconnectUnlessSignedOut()
      }
    }

    const reconnectUnlessSignedOut = async () => {
      let apiReachable = true
      try {
        await queryClient.fetchQuery({ ...meQueryOptions, staleTime: 0 })
      } catch (error) {
        if (isUnauthorized(error)) return
        apiReachable = false
      }
      if (disposed) return
      const delay = Math.min(1000 * 2 ** failures, MAX_RECONNECT_DELAY_MS)
      failures += 1
      if (apiReachable && !warned && failures >= REFUSALS_BEFORE_WARNING) {
        warned = true
        toast.warning(
          'Live updates are paused. Close other Token Splitwise tabs or reload this one.'
        )
      }
      timer = setTimeout(connect, delay)
    }

    connect()

    return () => {
      disposed = true
      clearTimeout(timer)
      source?.close()
    }
  }, [queryClient])
}
