import {
  type Accessor,
  type ParentProps,
  createContext,
  createEffect,
  createSignal,
  on,
  onCleanup,
  useContext,
} from 'solid-js'
import { themes } from 'virtual:themes'

export const modes = ['light', 'dark', 'system'] as const
export type Mode = (typeof modes)[number]
export type ResolvedMode = Exclude<Mode, 'system'>

// Mono first (the default; it sets no data-theme), then OpenCode's terminal
// and desktop themes. src/theme/theme-init.js applies the same rules before
// the first paint.
export const MONO = 'mono'
export const themeOptions = [
  { id: MONO, label: 'Mono', group: 'mono' as const, href: null },
  ...themes,
]
const hrefs = new Map(themes.map((theme) => [theme.id, theme.href]))
const isTheme = (id: string | null | undefined): id is string =>
  id === MONO || (id != null && hrefs.has(id))

// themeAvailable is false for an id we have no theme for, which keeps the
// theme followed so far; a null palette clears it.
export type OpenCodeTheme = {
  palette: string | null
  mode: ResolvedMode | null
  themeAvailable: boolean
}

export const MODE_KEY = 'token-splitwise-theme'
export const PALETTE_KEY = 'token-splitwise-palette'
export const MATCH_KEY = 'token-splitwise-match-opencode'
export const OPENCODE_PALETTE_KEY = 'token-splitwise-opencode-palette'
export const OPENCODE_MODE_KEY = 'token-splitwise-opencode-mode'
const DARK_QUERY = '(prefers-color-scheme: dark)'
const STYLESHEET_ID = 'theme-stylesheet'

// Throws when the browser blocks storage; the theme then lasts one page view.
function storage(): Storage | null {
  try {
    return window.localStorage
  } catch {
    return null
  }
}

function storeOrRemove(key: string, value: string | null) {
  if (value === null) storage()?.removeItem(key)
  else storage()?.setItem(key, value)
}

// localStorage is user-controlled: accept only a known value.
function readMode(): Mode {
  const stored = storage()?.getItem(MODE_KEY)
  return modes.find((mode) => mode === stored) ?? 'system'
}

function readPalette(): string {
  const stored = storage()?.getItem(PALETTE_KEY)
  const id = stored === 'tokyo-night' ? 'tokyonight' : stored
  return isTheme(id) ? id : MONO
}

function readMatch(): boolean | null {
  const stored = storage()?.getItem(MATCH_KEY)
  return stored === 'on' ? true : stored === 'off' ? false : null
}

// The theme last followed from OpenCode, kept so theme-init.js can apply it
// before the server answers.
// The theme followed from OpenCode is cached as tui-<name> or gui-<name>, so a
// desktop theme and a terminal theme of the same name stay apart. A bare name
// was cached by the React dashboard without its source: it resolves as an
// unknown source does.
export function followedTheme(cached: string | null | undefined) {
  if (cached == null || cached === MONO) return cached ?? null
  if (cached.startsWith('tui-')) return hrefs.has(cached) ? cached : null
  if (cached.startsWith('gui-')) {
    const id = cached.slice(4)
    return hrefs.has(id) && !id.startsWith('tui-') ? id : null
  }
  return openCodeThemeId(cached, null)
}

const cacheValue = (palette: string) =>
  palette === MONO || palette.startsWith('tui-') ? palette : `gui-${palette}`

// The id of the theme OpenCode reported: its terminal and desktop themes share
// names but not colours, so the reporting front end picks; an unknown front
// end gets the terminal theme if there is one.
export function openCodeThemeId(
  name: string,
  source: 'tui' | 'gui' | null | undefined
): string | null {
  const terminal = `tui-${name}`
  if (source !== 'gui' && hrefs.has(terminal)) return terminal
  if (source !== 'tui' && !name.startsWith('tui-') && hrefs.has(name))
    return name
  return null
}

function readOpenCode(): OpenCodeTheme {
  const palette = followedTheme(storage()?.getItem(OPENCODE_PALETTE_KEY))
  const mode = storage()?.getItem(OPENCODE_MODE_KEY)
  return {
    palette,
    mode: mode === 'light' || mode === 'dark' ? mode : null,
    themeAvailable: palette !== null,
  }
}

const systemMode = (): ResolvedMode =>
  window.matchMedia(DARK_QUERY).matches ? 'dark' : 'light'

let latest = 0

// The new stylesheet loads before the attributes switch, so the page never
// shows the fallback colours in between. Transitions are off for that frame.
function apply(palette: string, mode: ResolvedMode) {
  const request = ++latest
  const root = document.documentElement
  const current = document.getElementById(STYLESHEET_ID)
  const switchTo = () => {
    root.setAttribute('data-theme-switching', '')
    root.setAttribute('data-color-scheme', mode)
    root.style.colorScheme = mode
    if (palette === MONO) root.removeAttribute('data-theme')
    else root.setAttribute('data-theme', palette)
    requestAnimationFrame(() =>
      requestAnimationFrame(() => root.removeAttribute('data-theme-switching'))
    )
  }
  const href = hrefs.get(palette)
  if (!href) {
    switchTo()
    current?.remove()
    return
  }
  if (current?.getAttribute('href') === href) return switchTo()
  const link = document.createElement('link')
  link.rel = 'stylesheet'
  link.href = href
  link.addEventListener(
    'load',
    () => {
      // A later switch won: this stylesheet is no longer wanted.
      if (request !== latest) return link.remove()
      current?.remove()
      link.id = STYLESHEET_ID
      switchTo()
    },
    { once: true }
  )
  // Mono for this page load; the stored choice stays for the next.
  link.addEventListener(
    'error',
    () => {
      link.remove()
      if (request !== latest) return
      current?.remove()
      apply(MONO, mode)
    },
    { once: true }
  )
  document.head.append(link)
}

export function createTheme() {
  const [storedMode, setStoredMode] = createSignal<Mode>(readMode())
  const [storedPalette, setStoredPalette] = createSignal(readPalette())
  const [system, setSystem] = createSignal(systemMode())
  const [storedMatch, setStoredMatch] = createSignal(readMatch())
  const [openCode, setOpenCodeState] = createSignal(readOpenCode(), {
    equals: (a, b) =>
      a.palette === b.palette &&
      a.mode === b.mode &&
      a.themeAvailable === b.themeAvailable,
  })

  const matchOpenCode = () =>
    storedMatch() ?? (openCode().palette !== null || openCode().mode !== null)
  const mode = () => (matchOpenCode() && openCode().mode) || storedMode()
  const palette = () =>
    (matchOpenCode() && openCode().palette) || storedPalette()
  const resolvedMode: Accessor<ResolvedMode> = () => {
    const current = mode()
    return current === 'system' ? system() : current
  }

  const media = window.matchMedia(DARK_QUERY)
  const onSystemChange = () => setSystem(media.matches ? 'dark' : 'light')
  media.addEventListener('change', onSystemChange)
  onCleanup(() => media.removeEventListener('change', onSystemChange))

  createEffect(
    on([palette, resolvedMode], ([next, nextMode]) => apply(next, nextMode), {
      defer: true,
    })
  )

  const storeMode = (next: Mode) => {
    storage()?.setItem(MODE_KEY, next)
    setStoredMode(next)
  }
  const storePalette = (next: string) => {
    storage()?.setItem(PALETTE_KEY, next)
    setStoredPalette(next)
  }
  const setMatchOpenCode = (on: boolean) => {
    // Turning it off keeps what is on screen rather than jumping back to an
    // older choice.
    if (!on) {
      storeMode(mode())
      storePalette(palette())
    }
    storage()?.setItem(MATCH_KEY, on ? 'on' : 'off')
    setStoredMatch(on)
  }

  return {
    mode,
    resolvedMode,
    palette,
    matchOpenCode,
    openCode,
    setMode(next: Mode) {
      if (matchOpenCode()) setMatchOpenCode(false)
      storeMode(next)
    },
    setPalette(next: string) {
      if (!isTheme(next)) return
      if (matchOpenCode()) setMatchOpenCode(false)
      storePalette(next)
    },
    setMatchOpenCode,
    setOpenCode(reported: OpenCodeTheme) {
      if (reported.themeAvailable)
        storeOrRemove(
          OPENCODE_PALETTE_KEY,
          reported.palette && cacheValue(reported.palette)
        )
      storeOrRemove(OPENCODE_MODE_KEY, reported.mode)
      setOpenCodeState((current) =>
        reported.themeAvailable
          ? reported
          : { ...reported, palette: current.palette }
      )
    },
  }
}

type Theme = ReturnType<typeof createTheme>
const ThemeContext = createContext<Theme>()

export function ThemeProvider(props: ParentProps) {
  return (
    <ThemeContext.Provider value={createTheme()}>
      {props.children}
    </ThemeContext.Provider>
  )
}

export function useTheme() {
  const theme = useContext(ThemeContext)
  if (!theme) throw new Error('useTheme has to be used within <ThemeProvider>')
  return theme
}
