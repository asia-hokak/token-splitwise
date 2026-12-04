export const shortcuts = {
  palette: { key: 'k' },
  settings: { key: ',' },
  sidebar: { key: 'b' },
} as const

export type ShortcutId = keyof typeof shortcuts

// ui/sidebar already binds mod+b; binding it again would toggle twice, so it
// is listed above only for its chip.
export type BindableShortcut = Exclude<ShortcutId, 'sidebar'>

const spokenKeys: Record<string, string> = { ',': 'Comma' }

function isMacPlatform() {
  return /mac|iphone|ipad|ipod/i.test(navigator.platform)
}

export function shortcutKeys(id: ShortcutId) {
  const mac = isMacPlatform()
  const key = shortcuts[id].key
  return {
    shown: [mac ? '⌘' : 'Ctrl', key.toUpperCase()],
    spoken: `${mac ? 'Command' : 'Control'} ${spokenKeys[key] ?? key.toUpperCase()}`,
  }
}

export function matchesShortcut(event: KeyboardEvent, id: ShortcutId) {
  const mac = isMacPlatform()
  const mod = mac ? event.metaKey : event.ctrlKey
  const other = mac ? event.ctrlKey : event.metaKey
  if (!mod || other || event.altKey || event.shiftKey) return false
  return event.key.toLowerCase() === shortcuts[id].key
}

export function isTypingTarget(target: EventTarget | null) {
  return (
    target instanceof Element &&
    target.closest(
      'input, textarea, select, [contenteditable]:not([contenteditable="false"])'
    ) !== null
  )
}
