import type { components } from '@token-splitwise/sdk'
import { CircleCheck, CircleDashed, Lock } from 'lucide-react'
import { type StatusDisplay, shareStatuses } from '@/components/share-status'

type Borrowable = components['schemas']['Borrowable']

export function accessStatus(borrowable: Borrowable): StatusDisplay {
  if (borrowable.usable) {
    return { label: 'Usable', icon: CircleCheck, tone: 'text-success' }
  }
  if (borrowable.pending_request_id) {
    return { label: 'Requested', icon: CircleDashed, tone: 'text-info' }
  }
  if (borrowable.share) return shareStatuses[borrowable.share.status]
  return { label: 'Not shared', icon: Lock, tone: 'text-muted-foreground' }
}

export function canAsk(borrowable: Borrowable) {
  return (
    !borrowable.usable &&
    !borrowable.pending_request_id &&
    borrowable.share?.status !== 'scheduled'
  )
}
