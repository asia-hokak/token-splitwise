import { Show } from 'solid-js'
import { formatDate, formatDateTime, isValidTimestamp } from '@/lib/format'

// Medium date; `time` adds the short time.
export function DateTime(props: {
  value: string
  time?: boolean
  class?: string
}) {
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
        {props.time ? formatDateTime(props.value) : formatDate(props.value)}
      </time>
    </Show>
  )
}
