import { describedText } from '@/test/aria'
import { mockFetch } from '@/test/fetch-mock'
import { renderApp, testUser } from '@/test/render-app'
import { fireEvent, render, screen } from '@testing-library/react'
import { afterEach, describe, expect, test } from 'bun:test'
import {
  MATCH_OPENCODE_STORAGE_KEY,
  PALETTE_STORAGE_KEY,
  THEME_STORAGE_KEY,
  ThemeProvider,
  palettes,
} from '@/components/theme-provider'
import { AppearanceSection } from './components/appearance-section'

function renderSection() {
  render(
    <ThemeProvider>
      <AppearanceSection />
    </ThemeProvider>
  )
}

const root = () => document.documentElement
const themeSelect = () =>
  screen.getByRole<HTMLSelectElement>('combobox', { name: 'Theme' })
const modeRadio = (name: string) =>
  screen.getByRole<HTMLInputElement>('radio', { name })
const matchBox = () =>
  screen.getByRole<HTMLInputElement>('checkbox', { name: 'Match OpenCode' })
const pickTheme = (value: string) =>
  fireEvent.change(themeSelect(), { target: { value } })

afterEach(() => {
  root().removeAttribute('data-theme')
})

describe('Appearance', () => {
  test('the mode radios set the mode on <html> and persist it', () => {
    renderSection()
    expect(modeRadio('System').checked).toBe(true)

    fireEvent.click(modeRadio('Dark'))
    expect(root().classList.contains('dark')).toBe(true)
    expect(localStorage.getItem(THEME_STORAGE_KEY)).toBe('dark')
    expect(modeRadio('Dark').checked).toBe(true)

    fireEvent.click(modeRadio('Light'))
    expect(root().classList.contains('dark')).toBe(false)
    expect(localStorage.getItem(THEME_STORAGE_KEY)).toBe('light')
  })

  test('lists OpenCode, then Mono, then the rest, with Mono selected', () => {
    renderSection()
    const select = themeSelect()
    expect([...select.options].map((option) => option.value)).toEqual(
      palettes.map((p) => p.value)
    )
    expect(select.options[0]?.textContent).toBe('OpenCode')
    expect(select.value).toBe('mono')
    expect(root().hasAttribute('data-theme')).toBe(false)
  })

  test('picking a theme sets data-theme and persists it', () => {
    renderSection()
    pickTheme('oc-2')
    expect(root().getAttribute('data-theme')).toBe('oc-2')
    expect(localStorage.getItem(PALETTE_STORAGE_KEY)).toBe('oc-2')

    pickTheme('mono')
    expect(root().hasAttribute('data-theme')).toBe(false)
    expect(localStorage.getItem(PALETTE_STORAGE_KEY)).toBe('mono')
  })

  test('a manual pick turns Match OpenCode off and the checkbox turns it on', () => {
    localStorage.setItem(MATCH_OPENCODE_STORAGE_KEY, 'on')
    renderSection()
    expect(matchBox().checked).toBe(true)
    expect(describedText(matchBox())).toBe(
      'Waiting for OpenCode to report a theme'
    )

    pickTheme('nord')
    expect(matchBox().checked).toBe(false)
    expect(localStorage.getItem(MATCH_OPENCODE_STORAGE_KEY)).toBe('off')
    expect(describedText(matchBox())).toBe(
      'Use the theme and mode your OpenCode reports.'
    )

    fireEvent.click(matchBox())
    expect(matchBox().checked).toBe(true)
    expect(localStorage.getItem(MATCH_OPENCODE_STORAGE_KEY)).toBe('on')

    fireEvent.click(modeRadio('Dark'))
    expect(matchBox().checked).toBe(false)
  })

  test('/settings?tab=appearance opens on the Appearance tab', async () => {
    mockFetch((request) =>
      new URL(request.url).pathname === '/api/me'
        ? Response.json(testUser)
        : Response.json({ items: [], next_cursor: null })
    )
    renderApp('/settings?tab=appearance')

    await screen.findByRole('heading', { level: 2, name: 'Appearance' })
    expect(screen.getByRole('tab', { selected: true }).textContent).toBe(
      'Appearance'
    )
  })
})
