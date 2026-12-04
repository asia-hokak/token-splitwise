import { Show } from 'solid-js'
import { formatDate, formatDateTime, isValidTimestamp } from '@/lib/format'

type TimestampProps = { value: string; class?: string }

function Timestamp(
  props: TimestampProps & { format: (value: string) => string }
) {
  return (
    <Show
      when={isValidTimestamp(props.value)}
      fallback={
        <span class={`text-v2-text-text-muted ${props.class ?? ''}`}>—</span>
      }
    >
      <time
        datetime={props.value}
        class={`whitespace-nowrap ${props.class ?? ''}`}
      >
        {props.format(props.value)}
      </time>
    </Show>
  )
}

export function DateTime(props: TimestampProps) {
  return <Timestamp {...props} format={formatDateTime} />
}

export function DateOnly(props: TimestampProps) {
  return <Timestamp {...props} format={formatDate} />
}
