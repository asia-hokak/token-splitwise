import type { components } from '@token-splitwise/sdk'
import { CircleCheck, CircleDashed, Hand, Lock } from 'lucide-react'
import { type StatusDisplay, shareStatuses } from '@/components/share-status'

type Borrowable = components['schemas']['Borrowable']

export function accessStatus(borrowable: Borrowable): StatusDisplay {
  if (borrowable.usable) {
    return { label: 'Usable', icon: CircleCheck, tone: 'text-success' }
  }
  if (borrowable.pending_request_id) {
    return { label: 'Requested', icon: CircleDashed, tone: 'text-info' }
  }
  const { share } = borrowable
  // An ask-first share is active but unusable until a request is accepted.
  if (share?.approval_mode === 'ask' && share.status === 'active') {
    return { label: 'On request', icon: Hand, tone: 'text-info' }
  }
  if (share) return shareStatuses[share.status]
  return { label: 'Not shared', icon: Lock, tone: 'text-muted-foreground' }
}

export function canAsk(borrowable: Borrowable) {
  return (
    !borrowable.usable &&
    !borrowable.pending_request_id &&
    borrowable.share?.status !== 'scheduled'
  )
}
