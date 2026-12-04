import { setPlatform } from '@/test/platform'
import { renderWithRouter } from '@/test/render-router'
import { fireEvent, screen, waitFor, within } from '@testing-library/react'
import { afterEach, describe, expect, test } from 'bun:test'
import { useSidebar } from '@/components/ui/sidebar'
import { CommandPalette } from './command-palette'
import { palettes } from './theme-provider'

function SidebarState() {
  return <p data-testid='sidebar'>{useSidebar().state}</p>
}

async function renderPalette() {
  setPlatform('Linux x86_64')
  const view = renderWithRouter(
    <>
      <CommandPalette />
      <input aria-label='Elsewhere' />
      <SidebarState />
    </>
  )
  await screen.findByText('/borrow')
  return view
}

const ctrlK = { key: 'k', ctrlKey: true }
const dialog = () => screen.queryByRole('dialog', { name: 'Command palette' })
const search = () => screen.getByRole('combobox', { name: 'Search commands' })
const optionNames = () =>
  screen.queryAllByRole('option').map((option) => option.textContent)
const activeOption = () =>
  document.getElementById(search().getAttribute('aria-activedescendant') ?? '')
    ?.textContent

async function openWithButton() {
  fireEvent.click(screen.getByRole('button', { name: /^Search/ }))
  await screen.findByRole('dialog', { name: 'Command palette' })
}

function type(text: string) {
  fireEvent.change(search(), { target: { value: text } })
}

afterEach(() => {
  document.documentElement.removeAttribute('data-theme')
})

describe('CommandPalette', () => {
  test('opens on mod+k with the search focused', async () => {
    await renderPalette()
    expect(dialog() === null).toBe(true)
    fireEvent.keyDown(document.body, ctrlK)
    await screen.findByRole('dialog', { name: 'Command palette' })
    expect(document.activeElement === search()).toBe(true)
  })

  test('mod+k inside a text input does nothing', async () => {
    await renderPalette()
    fireEvent.keyDown(screen.getByRole('textbox', { name: 'Elsewhere' }), ctrlK)
    await new Promise((resolve) => setTimeout(resolve, 20))
    expect(dialog() === null).toBe(true)
  })

  test('opens from the button, and Escape closes it and returns focus', async () => {
    await renderPalette()
    const button = screen.getByRole('button', { name: /^Search/ })
    button.focus()
    await openWithButton()
    fireEvent.keyDown(search(), { key: 'Escape' })
    await waitFor(() => expect(dialog() === null).toBe(true))
    expect(document.activeElement === button).toBe(true)
  })

  test('wires the combobox to a grouped listbox', async () => {
    await renderPalette()
    await openWithButton()
    const listbox = screen.getByRole('listbox')
    expect(search().getAttribute('aria-controls')).toBe(listbox.id)
    expect(search().getAttribute('aria-expanded')).toBe('true')
    const groups = within(listbox)
      .getAllByRole('group')
      .map((group) => group.getAttribute('aria-labelledby'))
      .map((id) => document.getElementById(id ?? '')?.textContent)
    expect(groups).toEqual(['Go to', 'Actions', 'Theme'])
    const active = document.getElementById(
      search().getAttribute('aria-activedescendant') ?? ''
    )
    expect(active?.getAttribute('role')).toBe('option')
    expect(active?.getAttribute('aria-selected')).toBe('true')
  })

  test('filters case-insensitively and says when nothing matches', async () => {
    await renderPalette()
    await openWithButton()
    type('NOTIF')
    expect(optionNames()).toEqual(['Notifications'])
    expect(screen.queryByText('No results') === null).toBe(true)

    type('zzzz')
    expect(optionNames()).toEqual([])
    expect(search().hasAttribute('aria-activedescendant')).toBe(false)
    screen.getByText('No results')
  })

  test('arrow keys move the active option and Enter runs it', async () => {
    const { router } = await renderPalette()
    await openWithButton()
    expect(activeOption()).toBe('Borrow')
    fireEvent.keyDown(search(), { key: 'ArrowDown' })
    expect(activeOption()).toBe('Lend')
    fireEvent.keyDown(search(), { key: 'ArrowUp' })
    fireEvent.keyDown(search(), { key: 'ArrowUp' })
    expect(activeOption()).toBe(optionNames().at(-1))
    fireEvent.keyDown(search(), { key: 'ArrowDown' })
    fireEvent.keyDown(search(), { key: 'ArrowDown' })
    fireEvent.keyDown(search(), { key: 'Enter' })
    await waitFor(() => expect(router.state.location.pathname).toBe('/lend'))
    expect(dialog() === null).toBe(true)
  })

  test('Enter does nothing while an IME is composing', async () => {
    const { router } = await renderPalette()
    await openWithButton()
    fireEvent.keyDown(search(), { key: 'ArrowDown' })
    fireEvent.keyDown(search(), { key: 'Enter', isComposing: true })
    await new Promise((resolve) => setTimeout(resolve, 20))
    expect(router.state.location.pathname).toBe('/borrow')
    expect(dialog() === null).toBe(false)
  })

  test('goes to a settings section', async () => {
    const { router } = await renderPalette()
    await openWithButton()
    type('api keys')
    fireEvent.click(screen.getByRole('option', { name: 'Settings › API keys' }))
    await waitFor(() =>
      expect(router.state.location.search).toEqual({ tab: 'api-keys' })
    )
    expect(router.state.location.pathname).toBe('/settings')
  })

  test('shows each shortcut chip beside its item', async () => {
    await renderPalette()
    await openWithButton()
    screen.getByRole('option', { name: 'Settings Control Comma' })
    screen.getByRole('option', { name: 'Toggle sidebar Control B' })
  })

  test('toggles the sidebar', async () => {
    await renderPalette()
    await openWithButton()
    fireEvent.click(screen.getByRole('option', { name: /^Toggle sidebar/ }))
    expect(screen.getByTestId('sidebar').textContent).toBe('collapsed')
  })

  test('sets the mode and every palette the theme provider lists', async () => {
    await renderPalette()
    await openWithButton()
    fireEvent.click(screen.getByRole('option', { name: 'Dark mode' }))
    await waitFor(() => expect(dialog() === null).toBe(true))
    expect(document.documentElement.classList.contains('dark')).toBe(true)

    const coloured = palettes.find((p) => p.value !== 'mono')
    if (!coloured) throw new Error('the theme provider lists no palette')
    await openWithButton()
    type(coloured.label)
    fireEvent.click(screen.getByRole('option', { name: coloured.label }))
    await waitFor(() =>
      expect(document.documentElement.getAttribute('data-theme')).toBe(
        coloured.value
      )
    )

    await openWithButton()
    type('')
    const themeGroup = screen.getByRole('group', { name: 'Theme' })
    const names = within(themeGroup)
      .getAllByRole('option')
      .map((option) => option.textContent)
    expect(names).toEqual([
      'Light mode',
      'Dark mode(current)',
      'System mode',
      ...palettes.map((p) =>
        p.value === coloured.value ? `${p.label}(current)` : p.label
      ),
    ])
  })

  test('renders no inline styles, which the CSP would block', async () => {
    await renderPalette()
    const button = screen.getByRole('button', { name: /^Search/ })
    await openWithButton()
    const styled = dialog()?.querySelectorAll('[style]').length
    expect(styled).toBe(0)
    expect(button.querySelectorAll('[style]').length).toBe(0)
  })
})
