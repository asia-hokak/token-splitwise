import { createRoot } from 'solid-js'
import { afterEach, describe, expect, test } from 'bun:test'
import { themes } from 'virtual:themes'
import { themeFiles, themeInitScript } from '../../vite/themes.ts'
import {
  MATCH_KEY,
  MODE_KEY,
  OPENCODE_MODE_KEY,
  OPENCODE_PALETTE_KEY,
  PALETTE_KEY,
  createTheme,
  themeOptions,
} from './theme'

const script = themeInitScript(themeFiles())
const realMatchMedia = window.matchMedia
const realWrite = document.write

function setSystemDark(dark: boolean) {
  window.matchMedia = (query: string) =>
    // Partial MediaQueryList: only `matches` and the listeners are read.
    ({
      matches: dark && query === '(prefers-color-scheme: dark)',
      addEventListener: () => {},
      removeEventListener: () => {},
    }) as unknown as MediaQueryList
}

// What theme-init.js does to <html>, and the stylesheet it writes.
function runInit() {
  const written: string[] = []
  document.write = (html: string) => void written.push(html)
  // Tests only: the page loads the same script as a file.
  new Function(script)()
  document.write = realWrite
  const root = document.documentElement
  return {
    theme: root.getAttribute('data-theme'),
    scheme: root.getAttribute('data-color-scheme'),
    written,
  }
}

function inContext<T>(read: (theme: ReturnType<typeof createTheme>) => T): T {
  return createRoot((dispose) => {
    const value = read(createTheme())
    dispose()
    return value
  })
}

function store(values: Record<string, string | null>) {
  localStorage.clear()
  for (const [key, value] of Object.entries(values))
    if (value !== null) localStorage.setItem(key, value)
}

afterEach(() => {
  window.matchMedia = realMatchMedia
  document.write = realWrite
  localStorage.clear()
  const root = document.documentElement
  root.removeAttribute('data-theme')
  root.removeAttribute('data-color-scheme')
  root.style.colorScheme = ''
})

test('the theme list is Mono, then every terminal and desktop theme', () => {
  expect(themeOptions[0]?.id).toBe('mono')
  expect(themeOptions.slice(1).map((theme) => theme.id)).toEqual(
    themeFiles().map((file) => file.id)
  )
})

const modes = ['light', 'dark', 'system', 'evil<script>', null]
const palettes = [
  'mono',
  'tui-tokyonight',
  'oc-2',
  'tokyo-night',
  'zenburn',
  'evil<script>',
  null,
]
const matches = ['on', 'off', null]
const reported = [null, 'tui-opencode', 'dracula', 'nope']
const reportedModes = [null, 'light', 'dark']

describe('theme-init.js applies what the app would', () => {
  for (const dark of [false, true])
    for (const mode of modes)
      for (const palette of palettes)
        for (const match of matches)
          for (const openCodePalette of reported)
            for (const openCodeMode of reportedModes) {
              const name = JSON.stringify({
                dark,
                mode,
                palette,
                match,
                openCodePalette,
                openCodeMode,
              })
              test(name, () => {
                setSystemDark(dark)
                store({
                  [MODE_KEY]: mode,
                  [PALETTE_KEY]: palette,
                  [MATCH_KEY]: match,
                  [OPENCODE_PALETTE_KEY]: openCodePalette,
                  [OPENCODE_MODE_KEY]: openCodeMode,
                })
                const init = runInit()
                const app = inContext((theme) => ({
                  palette: theme.palette(),
                  mode: theme.resolvedMode(),
                }))
                const href = themes.find(
                  (theme) => theme.id === app.palette
                )?.href
                expect(init).toEqual({
                  theme: app.palette === 'mono' ? null : app.palette,
                  scheme: app.mode,
                  written: href
                    ? [
                        `<link id="theme-stylesheet" rel="stylesheet" href="${href}">`,
                      ]
                    : [],
                })
              })
            }
})

test('an old palette id and blocked storage fall back safely', () => {
  setSystemDark(false)
  store({ [PALETTE_KEY]: 'tokyo-night' })
  expect(runInit().theme).toBe('tokyonight')
  const real = Object.getOwnPropertyDescriptor(window, 'localStorage')!
  Object.defineProperty(window, 'localStorage', {
    configurable: true,
    get() {
      throw new DOMException('blocked', 'SecurityError')
    },
  })
  try {
    expect(runInit()).toEqual({ theme: null, scheme: 'light', written: [] })
    expect(inContext((theme) => theme.palette())).toBe('mono')
  } finally {
    Object.defineProperty(window, 'localStorage', real)
  }
})

test('a manual choice turns Match OpenCode off and keeps what was on screen', () => {
  store({ [OPENCODE_PALETTE_KEY]: 'tui-opencode', [OPENCODE_MODE_KEY]: 'dark' })
  const after = inContext((theme) => {
    const before = [theme.matchOpenCode(), theme.palette(), theme.mode()]
    theme.setPalette('oc-2')
    return {
      before,
      after: [theme.matchOpenCode(), theme.palette(), theme.mode()],
    }
  })
  expect(after).toEqual({
    before: [true, 'tui-opencode', 'dark'],
    after: [false, 'oc-2', 'dark'],
  })
  expect(localStorage.getItem(MATCH_KEY)).toBe('off')
  expect(localStorage.getItem(MODE_KEY)).toBe('dark')
})

test('a theme OpenCode reports that we lack keeps the one followed so far', () => {
  const result = inContext((theme) => {
    theme.setOpenCode({
      palette: 'tui-nord',
      mode: 'dark',
      themeAvailable: true,
    })
    theme.setOpenCode({ palette: null, mode: 'light', themeAvailable: false })
    return [theme.palette(), theme.resolvedMode()]
  })
  expect(result).toEqual(['tui-nord', 'light'])
  expect(localStorage.getItem(OPENCODE_PALETTE_KEY)).toBe('tui-nord')
})
