import { type JSX, Show, onCleanup } from 'solid-js'
import { Icon } from '@opencode/ui/icon'
import { Button } from '@/vendor/opencode-ui/src/actions/button/button'
import { Loader } from '@/vendor/opencode-ui/src/feedback/loader/loader'
import { containerOf, refocusIfLost } from './focus'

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

// Empty and error states sit centred in their region, as OpenCode's list
// empty state does (padding 32px 48px, 8px gaps).
const centred =
  'flex flex-col items-center justify-center gap-2 px-12 py-8 text-center text-[13px]'

export function ErrorState(props: {
  title: string
  description?: JSX.Element
  onRetry?: () => void
  retrying?: boolean
}) {
  let root: HTMLDivElement | undefined
  // Set by Try again, which unmounts once its retry succeeds and so drops
  // focus to <body>.
  let retryContainer: HTMLElement | null | undefined
  onCleanup(() => {
    const container = retryContainer
    if (container !== undefined) queueMicrotask(() => refocusIfLost(container))
  })
  return (
    <div ref={(element) => (root = element)} role='alert' class={centred}>
      <Icon name='circle-exclamation' class='text-v2-state-fg-danger' />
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
              if (props.retrying) return
              retryContainer = containerOf(root)
              retry()()
            }}
          >
            Try again
          </Button>
        )}
      </Show>
    </div>
  )
}

export function EmptyState(props: {
  title: string
  description?: string
  // An icon name from the vendored catalog.
  icon?: string
  action?: JSX.Element
}) {
  return (
    <div class={centred}>
      <Show when={props.icon}>
        {(icon) => <Icon name={icon()} class='text-v2-icon-icon-muted' />}
      </Show>
      <p class='font-medium text-v2-text-text-base'>{props.title}</p>
      <Show when={props.description}>
        <p class='text-v2-text-text-muted'>{props.description}</p>
      </Show>
      <Show when={props.action}>
        <div class='mt-2'>{props.action}</div>
      </Show>
    </div>
  )
}
