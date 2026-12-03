import { useRef } from 'react'

// Radix returns focus only to a DialogTrigger. Our dialogs open from plain
// buttons, so remember what had focus when the dialog opened and go back to it.
export function useReturnFocus() {
  const opener = useRef<HTMLElement | null>(null)
  return {
    onOpenAutoFocus: () => {
      const active = document.activeElement
      opener.current = active instanceof HTMLElement ? active : null
    },
    onCloseAutoFocus: (event: Event) => {
      event.preventDefault()
      if (opener.current?.isConnected) opener.current.focus()
    },
  }
}
