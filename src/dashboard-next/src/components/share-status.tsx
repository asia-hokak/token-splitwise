import { Show } from 'solid-js'
import { Icon } from '@opencode/ui/icon'
import type { components } from '@token-splitwise/sdk'
import { Badge } from '@/vendor/opencode-ui/src/data-display/badge/badge'
import type { IconName } from '@/vendor/opencode-ui/src/icons/catalog'

type ShareStatusValue = components['schemas']['ShareStatus']
type ShareRequestStatusValue = components['schemas']['ShareRequestStatus']

export type StatusDisplay = {
  label: string
  icon?: IconName
  tone: 'success' | 'info' | 'muted' | 'warning' | 'danger'
}

const tones: Record<StatusDisplay['tone'], string> = {
  success: 'text-v2-state-fg-success',
  info: 'text-v2-state-fg-info',
  muted: 'text-v2-icon-icon-muted',
  warning: 'text-v2-state-fg-warning',
  danger: 'text-v2-state-fg-danger',
}

export const shareStatuses: Record<ShareStatusValue, StatusDisplay> = {
  scheduled: { label: 'Scheduled', icon: 'clock', tone: 'info' },
  active: { label: 'Active', icon: 'circle-check', tone: 'success' },
  paused: { label: 'Paused', icon: 'stop', tone: 'warning' },
  expired: { label: 'Expired', icon: 'clock', tone: 'muted' },
  revoked: { label: 'Revoked', icon: 'circle-ban-sign', tone: 'danger' },
  exhausted: { label: 'Limit reached', icon: 'warning', tone: 'warning' },
}

export const shareRequestStatuses: Record<
  ShareRequestStatusValue,
  StatusDisplay
> = {
  pending: { label: 'Pending', icon: 'status', tone: 'info' },
  countered: { label: 'Counter-offer', icon: 'comment', tone: 'warning' },
  accepted: { label: 'Accepted', icon: 'circle-check', tone: 'success' },
  declined: { label: 'Declined', icon: 'circle-x', tone: 'danger' },
  withdrawn: { label: 'Withdrawn', icon: 'arrow-undo-down', tone: 'muted' },
}

// The label carries the meaning; the icon's tone only reinforces it.
export function StatusBadge(props: { display: StatusDisplay }) {
  return (
    <Badge appearance='standard'>
      <Show when={props.display.icon}>
        {(icon) => (
          <Icon
            name={icon()}
            size='small'
            aria-hidden='true'
            class={tones[props.display.tone]}
          />
        )}
      </Show>
      {props.display.label}
    </Badge>
  )
}

export function ShareStatus(props: { status: ShareStatusValue }) {
  return <StatusBadge display={shareStatuses[props.status]} />
}

export function ShareRequestStatus(props: { status: ShareRequestStatusValue }) {
  return <StatusBadge display={shareRequestStatuses[props.status]} />
}
