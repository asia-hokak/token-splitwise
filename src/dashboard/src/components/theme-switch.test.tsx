import { fireEvent, render, screen, waitFor } from '@testing-library/react'
import { afterEach, describe, expect, test } from 'bun:test'
import {
  PALETTE_STORAGE_KEY,
  THEME_STORAGE_KEY,
  ThemeProvider,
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

  test('a dark-only palette forces dark and disables the mode items', async () => {
    localStorage.setItem(THEME_STORAGE_KEY, 'light')
    renderSwitch()

    await choose(/^Tokyo Night/)
    expect(root().getAttribute('data-theme')).toBe('tokyo-night')
    expect(root().classList.contains('dark')).toBe(true)
    expect(root().style.colorScheme).toBe('dark')
    // The stored mode is kept for when a light-capable palette returns.
    expect(localStorage.getItem(THEME_STORAGE_KEY)).toBe('light')

    await openMenu()
    expect(
      screen.getByRole('menuitemradio', { name: /^Tokyo Night/ }).textContent
    ).toContain('Dark only')
    for (const mode of ['Light', 'Dark', 'System'])
      expect(
        screen
          .getByRole('menuitemradio', { name: mode })
          .getAttribute('aria-disabled')
      ).toBe('true')
  })
})
