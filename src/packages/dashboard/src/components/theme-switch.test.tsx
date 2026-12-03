import { fireEvent, render, screen } from '@testing-library/react'
import { describe, expect, test } from 'bun:test'
import { THEME_STORAGE_KEY, ThemeProvider } from './theme-provider'
import { ThemeSwitch } from './theme-switch'

function renderSwitch() {
  render(
    <ThemeProvider>
      <ThemeSwitch />
    </ThemeProvider>
  )
}

const root = () => document.documentElement

describe('ThemeSwitch', () => {
  test('toggles the .dark class on <html> and persists the choice', () => {
    renderSwitch()
    expect(root().classList.contains('dark')).toBe(false)

    fireEvent.click(
      screen.getByRole('button', { name: 'Switch to dark theme' })
    )
    expect(root().classList.contains('dark')).toBe(true)
    expect(localStorage.getItem(THEME_STORAGE_KEY)).toBe('dark')

    fireEvent.click(
      screen.getByRole('button', { name: 'Switch to light theme' })
    )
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
    expect(
      screen.getByRole('button', { name: 'Switch to dark theme' })
    ).toBeDefined()
  })
})
