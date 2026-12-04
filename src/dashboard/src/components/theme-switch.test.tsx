import { fireEvent, render, screen, waitFor } from '@testing-library/react'
import { afterEach, describe, expect, test } from 'bun:test'
import {
  PALETTE_STORAGE_KEY,
  THEME_STORAGE_KEY,
  ThemeProvider,
  palettes,
} from './theme-provider'
import { ThemeSwitch } from './theme-switch'

function renderSwitch() {
  render(
    <ThemeProvider>
      <ThemeSwitch />
    </ThemeProvider>
  )
}

const root = () => document.documentElement

async function choose(name: string | RegExp) {
  const trigger = screen.getByRole('button', { name: 'Change theme' })
  fireEvent.keyDown(trigger, { key: 'Enter' })
  fireEvent.click(await screen.findByRole('menuitemradio', { name }))
  // Focus goes back to the trigger once the menu has closed.
  await waitFor(() => expect(document.activeElement === trigger).toBe(true))
}

async function openMenu() {
  fireEvent.keyDown(screen.getByRole('button', { name: 'Change theme' }), {
    key: 'Enter',
  })
  await screen.findByRole('menu')
}

afterEach(() => {
  root().removeAttribute('data-theme')
})

describe('ThemeSwitch', () => {
  test('sets the mode on <html> and persists it', async () => {
    renderSwitch()
    expect(root().classList.contains('dark')).toBe(false)

    await choose('Dark')
    expect(root().classList.contains('dark')).toBe(true)
    expect(localStorage.getItem(THEME_STORAGE_KEY)).toBe('dark')

    await choose('Light')
    expect(root().classList.contains('dark')).toBe(false)
    expect(localStorage.getItem(THEME_STORAGE_KEY)).toBe('light')
  })

  test('restores a stored theme on load', () => {
    localStorage.setItem(THEME_STORAGE_KEY, 'dark')
    renderSwitch()
    expect(root().classList.contains('dark')).toBe(true)
  })

  test('ignores an unknown stored value and falls back to the system theme', () => {
    localStorage.setItem(THEME_STORAGE_KEY, 'evil<script>')
    renderSwitch()
    // happy-dom reports no dark preference, so system resolves to light.
    expect(root().classList.contains('dark')).toBe(false)
  })

  test('Mono is the default and sets no data-theme', async () => {
    renderSwitch()
    expect(root().hasAttribute('data-theme')).toBe(false)
    await openMenu()
    expect(
      screen
        .getByRole('menuitemradio', { name: 'Mono' })
        .getAttribute('aria-checked')
    ).toBe('true')
  })

  test('choosing a palette sets data-theme and persists it', async () => {
    renderSwitch()
    await choose('Catppuccin')
    expect(root().getAttribute('data-theme')).toBe('catppuccin')
    expect(localStorage.getItem(PALETTE_STORAGE_KEY)).toBe('catppuccin')
    expect(root().classList.contains('dark')).toBe(false)
  })

  test('choosing Mono removes data-theme', async () => {
    localStorage.setItem(PALETTE_STORAGE_KEY, 'nord')
    renderSwitch()
    expect(root().getAttribute('data-theme')).toBe('nord')

    await choose('Mono')
    expect(root().hasAttribute('data-theme')).toBe(false)
    expect(localStorage.getItem(PALETTE_STORAGE_KEY)).toBe('mono')
  })

  test('an unknown stored palette falls back to Mono', () => {
    localStorage.setItem(PALETTE_STORAGE_KEY, 'evil<script>')
    renderSwitch()
    expect(root().hasAttribute('data-theme')).toBe(false)
  })

  test('a stored tokyo-night opens as tokyonight', async () => {
    localStorage.setItem(PALETTE_STORAGE_KEY, 'tokyo-night')
    renderSwitch()
    expect(root().getAttribute('data-theme')).toBe('tokyonight')
    await openMenu()
    expect(
      screen
        .getByRole('menuitemradio', { name: 'Tokyonight' })
        .getAttribute('aria-checked')
    ).toBe('true')
  })

  test('the mode applies to every theme and is never disabled', async () => {
    localStorage.setItem(THEME_STORAGE_KEY, 'light')
    renderSwitch()

    await choose('Nord')
    expect(root().getAttribute('data-theme')).toBe('nord')
    expect(root().classList.contains('dark')).toBe(false)

    await choose('Dark')
    expect(root().getAttribute('data-theme')).toBe('nord')
    expect(root().classList.contains('dark')).toBe(true)

    await openMenu()
    for (const mode of ['Light', 'Dark', 'System'])
      expect(
        screen
          .getByRole('menuitemradio', { name: mode })
          .hasAttribute('aria-disabled')
      ).toBe(false)
    expect(screen.getByRole('menu').textContent).not.toContain('Dark only')
  })

  test('lists OpenCode, then Mono, then the rest alphabetically', async () => {
    renderSwitch()
    await openMenu()
    const themes = screen.getByRole('group', { name: 'Palette' })
    const labels = [...themes.querySelectorAll('[role="menuitemradio"]')].map(
      (item) => item.textContent ?? ''
    )
    expect(labels.slice(0, 2)).toEqual(['OpenCode', 'Mono'])
    const rest = labels.slice(2)
    expect(rest).toEqual([...rest].sort((a, b) => a.localeCompare(b)))
    expect(labels).toEqual(themeLabels)
  })

  test("OpenCode's own default theme oc-2 is labelled OpenCode", () => {
    expect(palettes.find((p) => p.value === 'oc-2')?.label).toBe('OpenCode')
  })

  test('choosing OpenCode sets data-theme oc-2', async () => {
    renderSwitch()
    await choose('OpenCode')
    expect(root().getAttribute('data-theme')).toBe('oc-2')
    expect(localStorage.getItem(PALETTE_STORAGE_KEY)).toBe('oc-2')
  })
})

const themeLabels = [
  'OpenCode',
  'Mono',
  'AMOLED',
  'Aura',
  'Ayu',
  'Carbonfox',
  'Catppuccin',
  'Catppuccin Frappé',
  'Catppuccin Macchiato',
  'Clear Blue',
  'Cobalt2',
  'Dracula',
  'Ember',
  'Ember Tint',
  'Everforest',
  'Flexoki',
  'Frost',
  'Gruvbox',
  'Kanagawa',
  'Material',
  'Matrix',
  'Mercury',
  'Monochrome Blue',
  'Monokai',
  'Night Owl',
  'Nord',
  'One Dark',
  'One Dark Pro',
  'Osaka Jade',
  'Palenight',
  'Rose Pine',
  'Shades of Purple',
  'Solarized',
  "Synthwave '84",
  'Tokyonight',
  'Vesper',
  'Zenburn',
]
