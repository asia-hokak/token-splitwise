import { useRef } from 'react'

// Radix returns focus only to a DialogTrigger. Our dialogs open from plain
// buttons, so remember what had focus when the dialog opened and go back to it.
// Confirmed removals refetch before the dialog closes, so a deleted row's
// opener is already gone: fall back to its nearest focusable container (a tab
// panel, or <main id='content' tabIndex={-1}>), else to #content.
export function useReturnFocus() {
  const opener = useRef<HTMLElement | null>(null)
  const container = useRef<HTMLElement | null>(null)
  return {
    onOpenAutoFocus: () => {
      const active = document.activeElement
      opener.current = active instanceof HTMLElement ? active : null
      container.current =
        opener.current?.parentElement?.closest<HTMLElement>('[tabindex]') ??
        null
    },
    onCloseAutoFocus: (event: Event) => {
      event.preventDefault()
      if (opener.current?.isConnected) return opener.current.focus()
      const fallback = container.current?.isConnected
        ? container.current
        : document.getElementById('content')
      fallback?.focus({ preventScroll: true })
    },
  }
}
