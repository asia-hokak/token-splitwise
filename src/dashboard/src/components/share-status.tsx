import type { components } from '@token-splitwise/sdk'
import {
  Ban,
  CircleCheck,
  CircleDashed,
  CirclePause,
  CircleX,
  Clock,
  Gauge,
  Hourglass,
  type LucideIcon,
  MessageSquareReply,
  Undo2,
} from 'lucide-react'
import { cn } from '@/lib/utils'
import { Badge } from '@/components/ui/badge'

type ShareStatus = components['schemas']['ShareStatus']
type ShareRequestStatus = components['schemas']['ShareRequestStatus']

export type StatusDisplay = { label: string; icon: LucideIcon; tone: string }

export const shareStatuses: Record<ShareStatus, StatusDisplay> = {
  scheduled: { label: 'Scheduled', icon: Clock, tone: 'text-info' },
  active: { label: 'Active', icon: CircleCheck, tone: 'text-success' },
  paused: { label: 'Paused', icon: CirclePause, tone: 'text-warning' },
  expired: {
    label: 'Expired',
    icon: Hourglass,
    tone: 'text-muted-foreground',
  },
  revoked: { label: 'Revoked', icon: Ban, tone: 'text-destructive' },
  exhausted: { label: 'Limit reached', icon: Gauge, tone: 'text-warning' },
}

export const shareRequestStatuses: Record<ShareRequestStatus, StatusDisplay> = {
  pending: { label: 'Pending', icon: CircleDashed, tone: 'text-info' },
  countered: {
    label: 'Counter-offer',
    icon: MessageSquareReply,
    tone: 'text-warning',
  },
  accepted: { label: 'Accepted', icon: CircleCheck, tone: 'text-success' },
  declined: { label: 'Declined', icon: CircleX, tone: 'text-destructive' },
  withdrawn: {
    label: 'Withdrawn',
    icon: Undo2,
    tone: 'text-muted-foreground',
  },
}

export function StatusBadge({ status }: { status: StatusDisplay }) {
  const Icon = status.icon
  return (
    <Badge variant='outline'>
      <Icon aria-hidden className={cn(status.tone)} />
      {status.label}
    </Badge>
  )
}
