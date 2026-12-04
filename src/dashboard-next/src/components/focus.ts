import type { JSX } from 'solid-js'
import type { useDialog } from '@/vendor/opencode-ui/src/context/dialog'

// Where focus goes when the element holding it is removed: its nearest
// focusable container (a tab panel, or <main id="content">), as React's
// useReturnFocus did.
export function containerOf(element: Element | null | undefined) {
  return element?.parentElement?.closest<HTMLElement>('[tabindex]') ?? null
}

function focusContainer(container: HTMLElement | null) {
  const target = container?.isConnected
    ? container
    : document.getElementById('content')
  target?.focus({ preventScroll: true })
}

// For a control that unmounts once its fetch succeeds.
export function refocusIfLost(container: HTMLElement | null) {
  const active = document.activeElement
  if (active && active !== document.body) return
  focusContainer(container)
}

// The vendored dialog returns focus to its opener only while that is still in
// the page, and a refetch on success often removes it (a revoked row, an Ask
// button that turned into "Requested"); then focus goes to the opener's
// container, once the closing dialog has let go of it.
export function showDialog(
  dialog: ReturnType<typeof useDialog>,
  element: () => JSX.Element,
  onClose?: () => void,
  id?: string
) {
  const opener = document.activeElement
  const container = containerOf(opener)
  return dialog.show(
    element,
    () => {
      onClose?.()
      queueMicrotask(() => {
        if (opener?.isConnected && opener !== document.body) return
        const active = document.activeElement
        const lost =
          !active ||
          active === document.body ||
          active.closest('[data-component="dialog-v2"]')
        if (lost) focusContainer(container)
      })
    },
    id
  )
}
