import { render } from '@testing-library/react'
import { afterEach, describe, expect, test } from 'bun:test'
import { THEME_STORAGE_KEY, ThemeProvider } from './theme-provider'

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
    dark: root.classList.contains('dark'),
    colorScheme: root.style.colorScheme,
  }
}

function resetHtml() {
  document.documentElement.className = ''
  document.documentElement.style.colorScheme = ''
}

afterEach(() => {
  window.matchMedia = realMatchMedia
  resetHtml()
})

const storedValues = ['light', 'dark', 'system', 'evil<script>', null]

describe('theme-init.js', () => {
  for (const systemDark of [false, true]) {
    for (const stored of storedValues) {
      test(`stored ${stored} with system ${systemDark ? 'dark' : 'light'} matches ThemeProvider`, () => {
        if (stored !== null) localStorage.setItem(THEME_STORAGE_KEY, stored)
        setSystemDark(systemDark)
        const dark = stored === 'dark' || (stored !== 'light' && systemDark)
        const expected = { dark, colorScheme: dark ? 'dark' : 'light' }

        new Function(initScript)()
        expect(htmlTheme()).toEqual(expected)

        resetHtml()
        render(<ThemeProvider>{null}</ThemeProvider>)
        expect(htmlTheme()).toEqual(expected)
      })
    }
  }
})
