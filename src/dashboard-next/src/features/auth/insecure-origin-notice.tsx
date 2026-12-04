import { Show } from 'solid-js'
import { Icon } from '@opencode/ui/icon'
import { insecureOriginMessage, isInsecureOrigin } from '@/lib/api'

export function InsecureOriginNotice() {
  return (
    <Show when={isInsecureOrigin()}>
      <p
        role='alert'
        class='flex items-start gap-2 rounded-[6px] border border-v2-state-border-warning bg-v2-state-bg-warning p-3 text-[13px] text-v2-text-text-base'
      >
        <Icon name='warning' class='shrink-0 text-v2-state-fg-warning' />
        {insecureOriginMessage}
      </p>
    </Show>
  )
}
