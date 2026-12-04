import { Icon } from '@opencode/ui/icon'
import type { components } from '@token-splitwise/sdk'
import { Badge } from '@/vendor/opencode-ui/src/data-display/badge/badge'

type ShareStatusValue = components['schemas']['ShareStatus']
type ShareRequestStatusValue = components['schemas']['ShareRequestStatus']
type StatusDisplay = { label: string; icon: string; tone: string }

const shareStatuses: Record<ShareStatusValue, StatusDisplay> = {
  scheduled: {
    label: 'Scheduled',
    icon: 'clock',
    tone: 'text-v2-state-fg-info',
  },
  active: {
    label: 'Active',
    icon: 'circle-check',
    tone: 'text-v2-state-fg-success',
  },
  paused: { label: 'Paused', icon: 'stop', tone: 'text-v2-state-fg-warning' },
  expired: { label: 'Expired', icon: 'clock', tone: 'text-v2-icon-icon-muted' },
  revoked: {
    label: 'Revoked',
    icon: 'circle-ban-sign',
    tone: 'text-v2-state-fg-danger',
  },
  exhausted: {
    label: 'Limit reached',
    icon: 'warning',
    tone: 'text-v2-state-fg-warning',
  },
}

const shareRequestStatuses: Record<ShareRequestStatusValue, StatusDisplay> = {
  pending: { label: 'Pending', icon: 'status', tone: 'text-v2-state-fg-info' },
  countered: {
    label: 'Counter-offer',
    icon: 'comment',
    tone: 'text-v2-state-fg-warning',
  },
  accepted: {
    label: 'Accepted',
    icon: 'circle-check',
    tone: 'text-v2-state-fg-success',
  },
  declined: {
    label: 'Declined',
    icon: 'circle-x',
    tone: 'text-v2-state-fg-danger',
  },
  withdrawn: {
    label: 'Withdrawn',
    icon: 'arrow-undo-down',
    tone: 'text-v2-icon-icon-muted',
  },
}

// The label carries the meaning; the icon's tone only reinforces it.
function StatusBadge(props: { status: StatusDisplay }) {
  return (
    <Badge appearance='standard'>
      <Icon
        name={props.status.icon}
        size='small'
        aria-hidden='true'
        class={props.status.tone}
      />
      {props.status.label}
    </Badge>
  )
}

export function ShareStatus(props: { status: ShareStatusValue }) {
  return <StatusBadge status={shareStatuses[props.status]} />
}

export function ShareRequestStatus(props: { status: ShareRequestStatusValue }) {
  return <StatusBadge status={shareRequestStatuses[props.status]} />
}
