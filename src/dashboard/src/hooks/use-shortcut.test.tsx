import { setPlatform } from '@/test/platform'
import { renderWithRouter } from '@/test/render-router'
import { fireEvent, render, screen, waitFor } from '@testing-library/react'
import { describe, expect, test } from 'bun:test'
import { useSidebar } from '@/components/ui/sidebar'
import { useGlobalShortcuts } from './use-global-shortcuts'
import { useShortcut } from './use-shortcut'

function Counter({ onFire }: { onFire: () => void }) {
  useShortcut('palette', onFire)
  return (
    <>
      <input aria-label='Name' />
      <textarea aria-label='Notes' />
      <select aria-label='Kind'>
        <option>One</option>
      </select>
      <div contentEditable suppressContentEditableWarning>
        <span>Editable</span>
      </div>
      <button>Plain</button>
    </>
  )
}

function renderCounter() {
  let fired = 0
  const view = render(<Counter onFire={() => fired++} />)
  return { ...view, fired: () => fired }
}

const ctrlK = { key: 'k', ctrlKey: true }

describe('useShortcut', () => {
  test('fires outside inputs and stops the browser default', () => {
    setPlatform('Linux x86_64')
    const { fired } = renderCounter()
    const event = new KeyboardEvent('keydown', {
      ...ctrlK,
      bubbles: true,
      cancelable: true,
    })
    screen.getByRole('button', { name: 'Plain' }).dispatchEvent(event)
    expect(fired()).toBe(1)
    expect(event.defaultPrevented).toBe(true)

    fireEvent.keyDown(document.body, { key: 'K', ctrlKey: true })
    expect(fired()).toBe(2)
  })

  test('ignores keystrokes inside inputs, textareas, selects and contenteditable', () => {
    setPlatform('Linux x86_64')
    const { fired } = renderCounter()
    fireEvent.keyDown(screen.getByRole('textbox', { name: 'Name' }), ctrlK)
    fireEvent.keyDown(screen.getByRole('textbox', { name: 'Notes' }), ctrlK)
    fireEvent.keyDown(screen.getByRole('combobox', { name: 'Kind' }), ctrlK)
    fireEvent.keyDown(screen.getByText('Editable'), ctrlK)
    expect(fired()).toBe(0)
  })

  test('ignores keystrokes while an IME is composing', () => {
    setPlatform('Linux x86_64')
    const { fired } = renderCounter()
    fireEvent.keyDown(document.body, { ...ctrlK, isComposing: true })
    fireEvent.keyDown(document.body, { ...ctrlK, keyCode: 229 })
    expect(fired()).toBe(0)
  })

  test('ignores other modifiers and a keystroke another handler already took', () => {
    setPlatform('Linux x86_64')
    const { fired } = renderCounter()
    fireEvent.keyDown(document.body, { ...ctrlK, shiftKey: true })
    fireEvent.keyDown(document.body, { ...ctrlK, altKey: true })
    fireEvent.keyDown(document.body, { key: 'k' })
    const taken = (event: KeyboardEvent) => event.preventDefault()
    document.body.addEventListener('keydown', taken)
    fireEvent.keyDown(document.body, ctrlK)
    document.body.removeEventListener('keydown', taken)
    expect(fired()).toBe(0)
  })

  test('uses Command on macOS and Control elsewhere', () => {
    setPlatform('MacIntel')
    const mac = renderCounter()
    fireEvent.keyDown(document.body, ctrlK)
    expect(mac.fired()).toBe(0)
    fireEvent.keyDown(document.body, { key: 'k', metaKey: true })
    expect(mac.fired()).toBe(1)
    mac.unmount()

    setPlatform('Win32')
    const windows = renderCounter()
    fireEvent.keyDown(document.body, { key: 'k', metaKey: true })
    expect(windows.fired()).toBe(0)
    fireEvent.keyDown(document.body, ctrlK)
    expect(windows.fired()).toBe(1)
  })

  test('stops listening on unmount', () => {
    setPlatform('Linux x86_64')
    const { fired, unmount } = renderCounter()
    unmount()
    fireEvent.keyDown(document.body, ctrlK)
    expect(fired()).toBe(0)
  })
})

function GlobalShortcuts() {
  useGlobalShortcuts()
  return null
}

function SidebarState() {
  return <p data-testid='sidebar'>{useSidebar().state}</p>
}

describe('useGlobalShortcuts', () => {
  test('mod+, opens settings', async () => {
    setPlatform('Linux x86_64')
    const { router } = renderWithRouter(<GlobalShortcuts />)
    await screen.findByText('/borrow')
    fireEvent.keyDown(document.body, { key: ',', ctrlKey: true })
    await waitFor(() =>
      expect(router.state.location.pathname).toBe('/settings')
    )
  })

  test('mod+, does nothing inside an input', async () => {
    setPlatform('Linux x86_64')
    const { router } = renderWithRouter(
      <>
        <GlobalShortcuts />
        <input aria-label='Search' />
      </>
    )
    await screen.findByText('/borrow')
    fireEvent.keyDown(screen.getByRole('textbox', { name: 'Search' }), {
      key: ',',
      ctrlKey: true,
    })
    await new Promise((resolve) => setTimeout(resolve, 20))
    expect(router.state.location.pathname).toBe('/borrow')
  })

  test('mod+b toggles the sidebar once, through the sidebar alone', async () => {
    setPlatform('Linux x86_64')
    renderWithRouter(
      <>
        <GlobalShortcuts />
        <SidebarState />
      </>
    )
    await screen.findByText('/borrow')
    expect(screen.getByTestId('sidebar').textContent).toBe('expanded')
    fireEvent.keyDown(document.body, { key: 'b', ctrlKey: true })
    expect(screen.getByTestId('sidebar').textContent).toBe('collapsed')
  })

  test('mod+b does nothing inside an input', async () => {
    setPlatform('Linux x86_64')
    renderWithRouter(
      <>
        <SidebarState />
        <input aria-label='Search' />
      </>
    )
    await screen.findByText('/borrow')
    fireEvent.keyDown(screen.getByRole('textbox', { name: 'Search' }), {
      key: 'b',
      ctrlKey: true,
    })
    expect(screen.getByTestId('sidebar').textContent).toBe('expanded')
  })
})
