import { onCleanup } from 'solid-js'
import {
  type ShortcutId,
  isTypingTarget,
  matchesShortcut,
} from '@/lib/shortcuts'

export function useShortcut(id: ShortcutId, handler: () => void) {
  const onKeyDown = (event: KeyboardEvent) => {
    // keyCode 229 is a keystroke an IME has taken, sent by some browsers
    // without isComposing.
    if (event.defaultPrevented || event.isComposing || event.keyCode === 229)
      return
    if (isTypingTarget(event.target) || !matchesShortcut(event, id)) return
    event.preventDefault()
    handler()
  }
  window.addEventListener('keydown', onKeyDown)
  onCleanup(() => window.removeEventListener('keydown', onKeyDown))
}
