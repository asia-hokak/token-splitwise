import {
  createContext,
  useCallback,
  useContext,
  useEffect,
  useState,
} from 'react'

const themes = ['light', 'dark', 'system'] as const
export type Theme = (typeof themes)[number]
type ResolvedTheme = Exclude<Theme, 'system'>

// Mono is :root/.dark, so it sets no data-theme; the rest are OpenCode's GUI
// themes under OpenCode's own ids, so a theme OpenCode reports maps 1:1.
// OpenCode's own default (oc-2) is listed first, then Mono (still the
// default here), then the rest by label. Other brand-named ones get a plain
// label. public/theme-init.js mirrors the ids; theme-init.test.tsx checks the
// two agree and match theme.css.
export const palettes = [
  { value: 'oc-2', label: 'OpenCode' },
  { value: 'mono', label: 'Mono' },
  { value: 'amoled', label: 'AMOLED' },
  { value: 'aura', label: 'Aura' },
  { value: 'ayu', label: 'Ayu' },
  { value: 'carbonfox', label: 'Carbonfox' },
  { value: 'catppuccin', label: 'Catppuccin' },
  { value: 'catppuccin-frappe', label: 'Catppuccin Frappé' },
  { value: 'catppuccin-macchiato', label: 'Catppuccin Macchiato' },
  { value: 'github', label: 'Clear Blue' },
  { value: 'cobalt2', label: 'Cobalt2' },
  { value: 'dracula', label: 'Dracula' },
  { value: 'orng', label: 'Ember' },
  { value: 'lucent-orng', label: 'Ember Tint' },
  { value: 'everforest', label: 'Everforest' },
  { value: 'flexoki', label: 'Flexoki' },
  { value: 'cursor', label: 'Frost' },
  { value: 'gruvbox', label: 'Gruvbox' },
  { value: 'kanagawa', label: 'Kanagawa' },
  { value: 'material', label: 'Material' },
  { value: 'matrix', label: 'Matrix' },
  { value: 'mercury', label: 'Mercury' },
  { value: 'vercel', label: 'Monochrome Blue' },
  { value: 'monokai', label: 'Monokai' },
  { value: 'nightowl', label: 'Night Owl' },
  { value: 'nord', label: 'Nord' },
  { value: 'one-dark', label: 'One Dark' },
  { value: 'onedarkpro', label: 'One Dark Pro' },
  { value: 'osaka-jade', label: 'Osaka Jade' },
  { value: 'palenight', label: 'Palenight' },
  { value: 'rosepine', label: 'Rose Pine' },
  { value: 'shadesofpurple', label: 'Shades of Purple' },
  { value: 'solarized', label: 'Solarized' },
  { value: 'synthwave84', label: "Synthwave '84" },
  { value: 'tokyonight', label: 'Tokyonight' },
  { value: 'vesper', label: 'Vesper' },
  { value: 'zenburn', label: 'Zenburn' },
] as const
export type Palette = (typeof palettes)[number]['value']
export type OpenCodeTheme = {
  palette: Palette | null
  mode: ResolvedTheme | null
}
// palette is the last one OpenCode reported that we have, kept while it
// reports an id we have no palette for; themeAvailable says which is the case.
export type FollowedOpenCode = OpenCodeTheme & { themeAvailable: boolean }

export const THEME_STORAGE_KEY = 'token-splitwise-theme'
export const PALETTE_STORAGE_KEY = 'token-splitwise-palette'
export const MATCH_OPENCODE_STORAGE_KEY = 'token-splitwise-match-opencode'
export const OPENCODE_PALETTE_STORAGE_KEY = 'token-splitwise-opencode-palette'
export const OPENCODE_MODE_STORAGE_KEY = 'token-splitwise-opencode-mode'
const DARK_QUERY = '(prefers-color-scheme: dark)'

type ThemeContextValue = {
  theme: Theme
  resolvedTheme: ResolvedTheme
  setTheme: (theme: Theme) => void
  palette: Palette
  setPalette: (palette: Palette) => void
  matchOpenCode: boolean
  setMatchOpenCode: (on: boolean) => void
  openCode: FollowedOpenCode
  setOpenCode: (reported: OpenCodeTheme) => void
}

const ThemeContext = createContext<ThemeContextValue | null>(null)

// Throws when the browser blocks storage; the theme then lasts one page view.
function storage(): Storage | null {
  try {
    return window.localStorage
  } catch {
    return null
  }
}

// localStorage is user-controlled: accept only a known value.
function readStoredTheme(): Theme {
  const stored = storage()?.getItem(THEME_STORAGE_KEY)
  return themes.find((theme) => theme === stored) ?? 'system'
}

// Ids that were renamed when the palettes became OpenCode's.
const aliases: Record<string, Palette> = { 'tokyo-night': 'tokyonight' }

function readStoredPalette(): Palette {
  const stored = storage()?.getItem(PALETTE_STORAGE_KEY) ?? ''
  const id = aliases[stored] ?? stored
  return palettes.find((p) => p.value === id)?.value ?? 'mono'
}

// The theme last followed from OpenCode, kept so theme-init.js can apply it
// before the server answers. Read with the same checks as the user's choice.
function readCachedOpenCode(): FollowedOpenCode {
  const stored = storage()?.getItem(OPENCODE_PALETTE_STORAGE_KEY)
  const mode = storage()?.getItem(OPENCODE_MODE_STORAGE_KEY)
  const palette = palettes.find((p) => p.value === stored)?.value ?? null
  return {
    palette,
    mode: mode === 'light' || mode === 'dark' ? mode : null,
    themeAvailable: palette !== null,
  }
}

function readStoredMatch(): boolean | null {
  const stored = storage()?.getItem(MATCH_OPENCODE_STORAGE_KEY)
  return stored === 'on' ? true : stored === 'off' ? false : null
}

function storeOrRemove(key: string, value: string | null) {
  if (value === null) storage()?.removeItem(key)
  else storage()?.setItem(key, value)
}

function systemTheme(): ResolvedTheme {
  return window.matchMedia(DARK_QUERY).matches ? 'dark' : 'light'
}

export function ThemeProvider({ children }: { children: React.ReactNode }) {
  const [storedTheme, setThemeState] = useState<Theme>(readStoredTheme)
  const [storedPalette, setPaletteState] = useState<Palette>(readStoredPalette)
  const [system, setSystem] = useState<ResolvedTheme>(systemTheme)
  const [storedMatch, setStoredMatch] = useState(readStoredMatch)
  const [openCode, setOpenCodeState] = useState(readCachedOpenCode)
  const matchOpenCode =
    storedMatch ?? (openCode.palette !== null || openCode.mode !== null)
  const theme = (matchOpenCode && openCode.mode) || storedTheme
  const palette = (matchOpenCode && openCode.palette) || storedPalette
  const resolvedTheme = theme === 'system' ? system : theme

  useEffect(() => {
    const media = window.matchMedia(DARK_QUERY)
    const onChange = () => setSystem(media.matches ? 'dark' : 'light')
    media.addEventListener('change', onChange)
    return () => media.removeEventListener('change', onChange)
  }, [])

  useEffect(() => {
    const root = document.documentElement
    root.classList.toggle('dark', resolvedTheme === 'dark')
    root.style.colorScheme = resolvedTheme
    if (palette === 'mono') root.removeAttribute('data-theme')
    else root.setAttribute('data-theme', palette)
  }, [resolvedTheme, palette])

  const storeTheme = (next: Theme) => {
    storage()?.setItem(THEME_STORAGE_KEY, next)
    setThemeState(next)
  }

  const storePalette = (next: Palette) => {
    storage()?.setItem(PALETTE_STORAGE_KEY, next)
    setPaletteState(next)
  }

  const setMatchOpenCode = (on: boolean) => {
    // Turning it off keeps what is on screen rather than jumping back to an
    // older choice.
    if (!on) {
      storeTheme(theme)
      storePalette(palette)
    }
    storage()?.setItem(MATCH_OPENCODE_STORAGE_KEY, on ? 'on' : 'off')
    setStoredMatch(on)
  }

  const setTheme = (next: Theme) => {
    if (matchOpenCode) setMatchOpenCode(false)
    storeTheme(next)
  }

  const setPalette = (next: Palette) => {
    if (matchOpenCode) setMatchOpenCode(false)
    storePalette(next)
  }

  const setOpenCode = useCallback((reported: OpenCodeTheme) => {
    if (reported.palette !== null)
      storage()?.setItem(OPENCODE_PALETTE_STORAGE_KEY, reported.palette)
    storeOrRemove(OPENCODE_MODE_STORAGE_KEY, reported.mode)
    setOpenCodeState((current) => {
      const next = {
        palette: reported.palette ?? current.palette,
        mode: reported.mode,
        themeAvailable: reported.palette !== null,
      }
      return next.palette === current.palette &&
        next.mode === current.mode &&
        next.themeAvailable === current.themeAvailable
        ? current
        : next
    })
  }, [])

  return (
    <ThemeContext
      value={{
        theme,
        resolvedTheme,
        setTheme,
        palette,
        setPalette,
        matchOpenCode,
        setMatchOpenCode,
        openCode,
        setOpenCode,
      }}
    >
      {children}
    </ThemeContext>
  )
}

export function useTheme() {
  const context = useContext(ThemeContext)
  if (!context)
    throw new Error('useTheme has to be used within <ThemeProvider>')
  return context
}
