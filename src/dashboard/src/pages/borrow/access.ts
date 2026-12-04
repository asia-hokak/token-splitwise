import { type StatusDisplay, shareStatuses } from '@/components/share-status'
import type { Borrowable } from './queries'

export function accessStatus({
  usable,
  pending_request_id,
  share,
}: Borrowable): StatusDisplay {
  // A usable share with an open request still shows its Use button.
  if (pending_request_id)
    return { label: 'Requested', icon: 'status', tone: 'info' }
  if (usable) return { label: 'Usable', icon: 'circle-check', tone: 'success' }
  // An ask-first share is active but unusable until a request is accepted.
  if (share?.approval_mode === 'ask' && share.status === 'active')
    return { label: 'On request', icon: 'help', tone: 'info' }
  if (share) return shareStatuses[share.status]
  return { label: 'Not shared', icon: 'lock', tone: 'muted' }
}

export function canAsk(borrowable: Borrowable) {
  return (
    !borrowable.usable &&
    !borrowable.pending_request_id &&
    borrowable.share?.status !== 'scheduled'
  )
}

// Asks for different terms; an open request (a counter-offer included) is
// answered under Your requests instead.
export function canAskAgain(borrowable: Borrowable) {
  return (
    borrowable.usable &&
    borrowable.share !== undefined &&
    !borrowable.pending_request_id
  )
}
