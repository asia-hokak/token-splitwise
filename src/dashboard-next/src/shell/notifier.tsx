import { Icon } from '@opencode/ui/icon'
import type { NotifyOptions } from '@/lib/notify'
import { showToast } from '@/vendor/opencode-ui/src/feedback/toast/toast'

// lib's notify() rendered as the vendored toast. That toast has no warning
// variant: a warning is a default toast with the warning icon.
export function showNotification({ variant, ...options }: NotifyOptions) {
  if (variant === 'warning') {
    showToast({
      ...options,
      variant: 'default',
      icon: () => <Icon name='warning' class='text-v2-state-fg-warning' />,
    })
  } else {
    showToast({ ...options, variant })
  }
}
