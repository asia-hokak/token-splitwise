import { type JSX, Show } from 'solid-js'
import { Icon } from '@opencode/ui/icon'
import { NetworkError } from '@/lib/api'
import { Button } from '@/vendor/opencode-ui/src/actions/button/button'
import { Loader } from '@/vendor/opencode-ui/src/feedback/loader/loader'

// STAND-IN: replace with errorMessage from @/lib/errors when lib lands; same
// signature, so only the imports change.
export function errorMessage(error: unknown): string {
  if (error instanceof NetworkError)
    return "Can't reach the server. Check your connection and try again."
  return 'Something went wrong. Try again.'
}

export function LoadingState(props: { label?: string }) {
  return (
    <div
      role='status'
      class='flex items-center gap-2 py-2 text-[13px] text-v2-text-text-muted'
    >
      <Loader aria-hidden='true' />
      {props.label ?? 'Loading…'}
    </div>
  )
}

export function ErrorState(props: {
  title: string
  description?: JSX.Element
  onRetry?: () => void
  retrying?: boolean
}) {
  return (
    <div role='alert' class='flex items-start gap-2 py-2 text-[13px]'>
      <Icon
        name='circle-exclamation'
        class='shrink-0 text-v2-state-fg-danger'
      />
      <div class='flex min-w-0 flex-col items-start gap-1'>
        <p class='font-medium text-v2-text-text-base'>{props.title}</p>
        <Show when={props.description}>
          <p class='text-v2-text-text-muted'>{props.description}</p>
        </Show>
        <Show when={props.onRetry}>
          {(retry) => (
            // aria-disabled, not disabled: a disabled button drops focus.
            <Button
              class='mt-2'
              variant={props.retrying ? 'loading' : 'neutral'}
              aria-disabled={props.retrying}
              onClick={() => {
                if (!props.retrying) retry()()
              }}
            >
              Try again
            </Button>
          )}
        </Show>
      </div>
    </div>
  )
}

export function EmptyState(props: { title: string; description?: string }) {
  return (
    <div class='flex flex-col gap-1 py-6 text-center text-[13px]'>
      <p class='font-medium text-v2-text-text-base'>{props.title}</p>
      <Show when={props.description}>
        <p class='text-v2-text-text-muted'>{props.description}</p>
      </Show>
    </div>
  )
}
