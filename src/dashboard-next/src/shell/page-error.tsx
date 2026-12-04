import { type JSX, createEffect, on } from 'solid-js'
import { useLocation } from '@solidjs/router'
import { Button } from '@/vendor/opencode-ui/src/actions/button/button'

// Never renders the error itself: its message can carry request details.
// Navigating away clears the error, as React's router does.
function PageError(props: { reset: () => void }) {
  const location = useLocation()
  createEffect(
    on(
      () => location.pathname + location.search,
      () => props.reset(),
      { defer: true }
    )
  )

  return (
    <>
      <h1 class='text-[20px] leading-7 font-medium text-v2-text-text-base'>
        Something went wrong on this page
      </h1>
      <p class='text-[13px] text-v2-text-text-muted'>
        Try again. If it keeps happening, reload the app.
      </p>
      <Button class='mt-4' icon='refresh' onClick={() => props.reset()}>
        Try again
      </Button>
    </>
  )
}

export const centred =
  'flex flex-col items-center justify-center gap-2 text-center'

// Inside the shell: fills the page's <main>.
export function ShellPageError(_: unknown, reset: () => void): JSX.Element {
  return (
    <div class={`h-full ${centred}`}>
      <PageError reset={reset} />
    </div>
  )
}

// Outside the shell: the page's own full-height <main>.
export function BarePageError(_: unknown, reset: () => void): JSX.Element {
  return (
    <main id='content' class={`min-h-svh px-4 ${centred}`}>
      <PageError reset={reset} />
    </main>
  )
}
