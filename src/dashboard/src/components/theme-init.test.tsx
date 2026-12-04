import { fireEvent, render, screen } from '@testing-library/react'
import { afterEach, describe, expect, test } from 'bun:test'
import {
  PALETTE_STORAGE_KEY,
  THEME_STORAGE_KEY,
  ThemeProvider,
  palettes,
} from './theme-provider'
import { ThemeSwitch } from './theme-switch'

const initScript = await Bun.file(
  new URL('../../public/theme-init.js', import.meta.url)
).text()

const realMatchMedia = window.matchMedia

function setSystemDark(dark: boolean) {
  window.matchMedia = (query: string) =>
    // Partial MediaQueryList: only `matches` and the listeners are read.
    ({
      matches: dark && query === '(prefers-color-scheme: dark)',
      media: query,
      addEventListener: () => {},
      removeEventListener: () => {},
    }) as unknown as MediaQueryList
}

function htmlTheme() {
  const root = document.documentElement
  return {
    dataTheme: root.getAttribute('data-theme'),
    dark: root.classList.contains('dark'),
    colorScheme: root.style.colorScheme,
  }
}

function resetHtml() {
  document.documentElement.className = ''
  document.documentElement.style.colorScheme = ''
  document.documentElement.removeAttribute('data-theme')
}

afterEach(() => {
  window.matchMedia = realMatchMedia
  resetHtml()
})

function blockStorage() {
  const real = Object.getOwnPropertyDescriptor(window, 'localStorage')
  Object.defineProperty(window, 'localStorage', {
    configurable: true,
    get() {
      throw new DOMException('Storage is blocked', 'SecurityError')
    },
  })
  return () => {
    if (real) Object.defineProperty(window, 'localStorage', real)
  }
}

const storedModes = ['light', 'dark', 'system', 'evil<script>', null]
const darkOnly = [
  'catppuccin-frappe',
  'catppuccin-macchiato',
  'one-dark',
  'nord',
  'dracula',
  'tokyo-night',
]
const storedPalettes = [...palettes.map((p) => p.value), 'evil<script>', null]

test('the provider marks exactly the dark-only palettes', () => {
  expect(
    palettes.filter((p) => p.darkOnly).map((p): string => p.value)
  ).toEqual(darkOnly)
})

describe('theme-init.js', () => {
  for (const palette of storedPalettes) {
    for (const mode of storedModes) {
      test(`palette ${palette} with mode ${mode} matches ThemeProvider`, () => {
        for (const systemDark of [false, true]) {
          localStorage.clear()
          if (palette !== null)
            localStorage.setItem(PALETTE_STORAGE_KEY, palette)
          if (mode !== null) localStorage.setItem(THEME_STORAGE_KEY, mode)
          setSystemDark(systemDark)
          const forced = darkOnly.includes(palette ?? '')
          const dark =
            forced || mode === 'dark' || (mode !== 'light' && systemDark)
          const expected = {
            dataTheme: forced || palette === 'catppuccin' ? palette : null,
            dark,
            colorScheme: dark ? 'dark' : 'light',
          }

          resetHtml()
          new Function(initScript)()
          expect(htmlTheme()).toEqual(expected)

          resetHtml()
          const { unmount } = render(<ThemeProvider>{null}</ThemeProvider>)
          expect(htmlTheme()).toEqual(expected)
          unmount()
        }
      })
    }
  }
})

describe('with storage blocked', () => {
  test('the script and ThemeProvider follow the OS and switching still works', () => {
    setSystemDark(true)
    const restoreStorage = blockStorage()
    try {
      new Function(initScript)()
      expect(htmlTheme().dark).toBe(true)

      resetHtml()
      render(
        <ThemeProvider>
          <ThemeSwitch />
        </ThemeProvider>
      )
      expect(htmlTheme().dark).toBe(true)

      fireEvent.keyDown(screen.getByRole('button', { name: 'Change theme' }), {
        key: 'Enter',
      })
      fireEvent.click(screen.getByRole('menuitemradio', { name: 'Light' }))
      expect(htmlTheme().dark).toBe(false)
    } finally {
      restoreStorage()
    }
  })
})
