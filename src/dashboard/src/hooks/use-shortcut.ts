import { useEffect, useEffectEvent } from 'react'
import {
  type BindableShortcut,
  isTypingTarget,
  matchesShortcut,
} from '@/lib/shortcuts'

export function useShortcut(id: BindableShortcut, handler: () => void) {
  const onShortcut = useEffectEvent(handler)

  useEffect(() => {
    const onKeyDown = (event: KeyboardEvent) => {
      // keyCode 229 is a keystroke an IME has taken, sent by some browsers
      // without isComposing.
      if (event.defaultPrevented || event.isComposing || event.keyCode === 229)
        return
      if (isTypingTarget(event.target) || !matchesShortcut(event, id)) return
      event.preventDefault()
      onShortcut()
    }
    window.addEventListener('keydown', onKeyDown)
    return () => window.removeEventListener('keydown', onKeyDown)
  }, [id])
}
