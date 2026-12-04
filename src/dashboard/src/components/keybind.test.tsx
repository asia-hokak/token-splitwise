import { setPlatform } from '@/test/platform'
import { render } from '@testing-library/react'
import { describe, expect, test } from 'bun:test'
import { Keybind } from './keybind'

function chip(shortcut: 'palette' | 'settings' | 'sidebar') {
  const { container, unmount } = render(<Keybind shortcut={shortcut} />)
  const kbd = container.querySelector('kbd')
  const shown = [...(kbd?.querySelectorAll('[aria-hidden="true"]') ?? [])]
    .map((key) => key.textContent)
    .join(' ')
  const spoken = kbd?.querySelector('.sr-only')?.textContent
  unmount()
  return { shown, spoken }
}

describe('Keybind', () => {
  test('shows ⌘ and says Command on macOS', () => {
    setPlatform('MacIntel')
    expect(chip('palette')).toEqual({ shown: '⌘ K', spoken: 'Command K' })
  })

  test('shows Ctrl and says Control elsewhere', () => {
    setPlatform('Win32')
    expect(chip('palette')).toEqual({ shown: 'Ctrl K', spoken: 'Control K' })
    setPlatform('Linux x86_64')
    expect(chip('sidebar')).toEqual({ shown: 'Ctrl B', spoken: 'Control B' })
  })

  test('names punctuation keys for screen readers', () => {
    setPlatform('Linux x86_64')
    expect(chip('settings')).toEqual({
      shown: 'Ctrl ,',
      spoken: 'Control Comma',
    })
  })
})
