import { fireEvent, render, screen } from '@testing-library/react'
import { afterEach, describe, expect, test } from 'bun:test'
import {
  MATCH_OPENCODE_STORAGE_KEY,
  OPENCODE_MODE_STORAGE_KEY,
  OPENCODE_PALETTE_STORAGE_KEY,
  PALETTE_STORAGE_KEY,
  THEME_STORAGE_KEY,
  ThemeProvider,
  palettes,
} from './theme-provider'
import { ThemeSwitch } from './theme-switch'

const initScript = await Bun.file(
  new URL('../../public/theme-init.js', import.meta.url)
).text()
const themeCss = await Bun.file(
  new URL('../styles/theme.css', import.meta.url)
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
// Mono, a light-and-dark theme, an id that changed, its old alias and junk.
const storedPalettes = [
  'mono',
  'catppuccin',
  'tokyonight',
  'tokyo-night',
  'evil<script>',
  null,
]
const ids = new Set(palettes.map((p): string => p.value))

function expectedTheme(palette: string | null) {
  if (palette === 'tokyo-night') return 'tokyonight'
  return palette !== null && palette !== 'mono' && ids.has(palette)
    ? palette
    : null
}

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
          const dark = mode === 'dark' || (mode !== 'light' && systemDark)
          const expected = {
            dataTheme: expectedTheme(palette),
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

  test('knows every palette the picker offers', () => {
    const applied = palettes.map((p) => {
      localStorage.clear()
      localStorage.setItem(PALETTE_STORAGE_KEY, p.value)
      resetHtml()
      new Function(initScript)()
      return htmlTheme().dataTheme
    })
    expect(applied).toEqual(
      palettes.map((p) => (p.value === 'mono' ? null : p.value))
    )
  })
})

test('the picker offers exactly the themes theme.css defines', () => {
  const defined = new Set(
    [...themeCss.matchAll(/\[data-theme='([\w-]+)'\]/g)].map(
      ([, id = '']) => id
    )
  )
  expect(
    palettes
      .map((p): string => p.value)
      .filter((id) => id !== 'mono')
      .sort()
  ).toEqual([...defined].sort())
})

describe('theme-init.js with a cached OpenCode theme', () => {
  const cachedPalettes = [
    'tokyonight',
    'oc-2',
    'mono',
    'tokyo-night',
    'evil<script>',
    null,
  ]
  const cachedModes = ['light', 'dark', 'evil', null]
  for (const match of ['on', 'off', 'evil', null]) {
    test(`Match stored as ${match} agrees with ThemeProvider`, () => {
      for (const cachedPalette of cachedPalettes) {
        for (const cachedMode of cachedModes) {
          localStorage.clear()
          localStorage.setItem(PALETTE_STORAGE_KEY, 'catppuccin')
          localStorage.setItem(THEME_STORAGE_KEY, 'light')
          if (match !== null)
            localStorage.setItem(MATCH_OPENCODE_STORAGE_KEY, match)
          if (cachedPalette !== null)
            localStorage.setItem(OPENCODE_PALETTE_STORAGE_KEY, cachedPalette)
          if (cachedMode !== null)
            localStorage.setItem(OPENCODE_MODE_STORAGE_KEY, cachedMode)
          setSystemDark(false)
          const follow = match !== 'off'
          const palette =
            follow && cachedPalette !== null && ids.has(cachedPalette)
              ? cachedPalette
              : 'catppuccin'
          const dark = follow && cachedMode === 'dark'
          const expected = {
            dataTheme: palette === 'mono' ? null : palette,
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
      }
    })
  }

  test('applies the cached OpenCode theme before paint while Match is on', () => {
    localStorage.setItem(PALETTE_STORAGE_KEY, 'mono')
    localStorage.setItem(THEME_STORAGE_KEY, 'light')
    localStorage.setItem(MATCH_OPENCODE_STORAGE_KEY, 'on')
    localStorage.setItem(OPENCODE_PALETTE_STORAGE_KEY, 'catppuccin')
    localStorage.setItem(OPENCODE_MODE_STORAGE_KEY, 'dark')
    new Function(initScript)()
    expect(htmlTheme()).toEqual({
      dataTheme: 'catppuccin',
      dark: true,
      colorScheme: 'dark',
    })
  })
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
