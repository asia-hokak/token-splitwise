import { useEffect } from 'react'
import { useQueryClient } from '@tanstack/react-query'
import { type components, parseEvent } from '@token-splitwise/sdk'
import { toast } from 'sonner'
import { apiBaseUrl, isUnauthorized } from '@/lib/api'
import { meQueryOptions } from '@/lib/session'

type NotificationKind = components['schemas']['NotificationKind']

const shareQueries = ['shares', 'borrow']

const affectedQueries: Record<NotificationKind, string[]> = {
  friend_request: ['friend-requests', 'friends'],
  share_request: ['share-requests'],
  share_request_decided: ['share-requests', ...shareQueries],
  share_created: shareQueries,
  share_changed: shareQueries,
  share_limit_near: shareQueries,
  share_limit_reached: shareQueries,
  share_expired: shareQueries,
  settlement_proposed: ['settlements'],
  settlement_decided: ['settlements', 'balances', 'expenses', 'friends'],
}

const everyAffectedQuery = [
  'notifications',
  ...new Set(Object.values(affectedQueries).flat()),
]

const MAX_RECONNECT_DELAY_MS = 30_000

export function useEventStream() {
  const queryClient = useQueryClient()

  useEffect(() => {
    // Every browser has EventSource; the happy-dom test environment does not.
    if (typeof EventSource === 'undefined') return
    const withCredentials =
      new URL(apiBaseUrl).origin !== window.location.origin
    let source: EventSource | undefined
    let timer: ReturnType<typeof setTimeout> | undefined
    let failures = 0
    let disposed = false

    const invalidate = (key: string) =>
      void queryClient.invalidateQueries({ queryKey: [key] })

    const connect = () => {
      const current = new EventSource(`${apiBaseUrl}/events`, {
        withCredentials,
      })
      source = current

      current.onopen = () => {
        // A new EventSource sends no Last-Event-ID, so events sent while it
        // was down are caught only by refetching what they would have changed.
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
        invalidate('notifications')
        affectedQueries[notification.kind].forEach(invalidate)
        toast(notification.title, { description: notification.body })
      }

      current.onerror = () => {
        // While CONNECTING the browser retries by itself and resends
        // Last-Event-ID; CLOSED means it gave up on a non-200 response.
        if (current.readyState !== EventSource.CLOSED) return
        void reconnectUnlessSignedOut()
      }
    }

    const reconnectUnlessSignedOut = async () => {
      try {
        await queryClient.fetchQuery({ ...meQueryOptions, staleTime: 0 })
      } catch (error) {
        if (isUnauthorized(error)) return
      }
      if (disposed) return
      const delay = Math.min(1000 * 2 ** failures, MAX_RECONNECT_DELAY_MS)
      failures += 1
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
