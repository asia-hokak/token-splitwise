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
  followedTheme,
  openCodeThemeId,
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
// File ids, ids the React dashboard stored, a GPL theme we leave out, junk.
const palettes = [
  'mono',
  'tui-tokyonight',
  'oc-2',
  'catppuccin',
  'tokyo-night',
  'zenburn',
  'evil<script>',
  null,
]
const matches = ['on', 'off', null]
// Both prefixes, bare values the React dashboard cached, and misses.
const reported = [
  null,
  'tui-opencode',
  'tui-catppuccin',
  'gui-catppuccin',
  'gui-oc-2',
  'gui-tui-nord',
  'oc-2',
  'catppuccin',
  'tokyonight',
  'mono',
  'nope',
]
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

test('ids the React dashboard stored keep their desktop theme', () => {
  setSystemDark(false)
  for (const id of ['oc-2', 'catppuccin', 'tokyonight', 'tokyo-night']) {
    store({ [PALETTE_KEY]: id })
    const expected = id === 'tokyo-night' ? 'tokyonight' : id
    expect([runInit().theme, inContext((theme) => theme.palette())]).toEqual([
      expected,
      expected,
    ])
  }
  store({ [PALETTE_KEY]: 'nord-but-not' })
  expect([runInit().theme, inContext((theme) => theme.palette())]).toEqual([
    null,
    'mono',
  ])
})

test('a cached OpenCode theme resolves by its source prefix', () => {
  const cases: [string, string | null][] = [
    ['tui-catppuccin', 'tui-catppuccin'],
    ['gui-catppuccin', 'catppuccin'],
    ['gui-tui-nord', null],
    ['tui-oc-2', null],
    // Bare: cached by the React dashboard, which did not know the source.
    ['catppuccin', 'tui-catppuccin'],
    ['tokyonight', 'tui-tokyonight'],
    ['oc-2', 'oc-2'],
    ['nope', null],
  ]
  for (const [cached, expected] of cases)
    expect([cached, followedTheme(cached)]).toEqual([cached, expected])
})

test('the followed theme is cached with its source', () => {
  const cached = (palette: string) => {
    inContext((theme) =>
      theme.setOpenCode({ palette, mode: null, themeAvailable: true })
    )
    return localStorage.getItem(OPENCODE_PALETTE_KEY)
  }
  expect(cached('tui-catppuccin')).toBe('tui-catppuccin')
  expect(cached('catppuccin')).toBe('gui-catppuccin')
  expect(cached('mono')).toBe('mono')
})

test('the reporting front end picks between same-named themes', () => {
  expect(openCodeThemeId('catppuccin', 'tui')).toBe('tui-catppuccin')
  expect(openCodeThemeId('catppuccin', 'gui')).toBe('catppuccin')
  expect(openCodeThemeId('catppuccin', null)).toBe('tui-catppuccin')
  expect(openCodeThemeId('opencode', 'gui')).toBeNull()
  expect(openCodeThemeId('oc-2', 'tui')).toBeNull()
  expect(openCodeThemeId('oc-2', null)).toBe('oc-2')
})

test('a theme stylesheet that fails to load leaves Mono for the page', () => {
  setSystemDark(true)
  store({ [PALETTE_KEY]: 'oc-2' })
  expect(runInit().theme).toBe('oc-2')
  const link = document.createElement('link')
  link.id = 'theme-stylesheet'
  document.head.append(link)
  link.dispatchEvent(new Event('error'))
  expect(document.documentElement.getAttribute('data-theme')).toBeNull()
  expect(document.getElementById('theme-stylesheet') === null).toBe(true)
  expect(localStorage.getItem(PALETTE_KEY)).toBe('oc-2')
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

test('switching to a stylesheet that fails to load leaves Mono, stored choice kept', () => {
  setSystemDark(true)
  document.documentElement.setAttribute('data-theme', 'tui-nord')
  const { theme, dispose } = createRoot((dispose) => ({
    theme: createTheme(),
    dispose,
  }))
  // happy-dom loads no stylesheets: the link fires "error" at once.
  theme.setPalette('oc-2')
  dispose()
  expect(document.documentElement.getAttribute('data-theme')).toBeNull()
  expect(document.head.querySelectorAll('link[rel="stylesheet"]').length).toBe(
    0
  )
  expect(localStorage.getItem(PALETTE_KEY)).toBe('oc-2')
})
