import { createContext, useContext, useEffect, useState } from 'react'

const themes = ['light', 'dark', 'system'] as const
export type Theme = (typeof themes)[number]
type ResolvedTheme = Exclude<Theme, 'system'>

// Mono is :root/.dark, so it sets no data-theme. public/theme-init.js mirrors
// this list; theme-init.test.tsx checks the two agree.
export const palettes = [
  { value: 'mono', label: 'Mono', darkOnly: false },
  { value: 'catppuccin', label: 'Catppuccin', darkOnly: false },
  { value: 'catppuccin-frappe', label: 'Catppuccin Frappé', darkOnly: true },
  {
    value: 'catppuccin-macchiato',
    label: 'Catppuccin Macchiato',
    darkOnly: true,
  },
  { value: 'one-dark', label: 'One Dark', darkOnly: true },
  { value: 'nord', label: 'Nord', darkOnly: true },
  { value: 'dracula', label: 'Dracula', darkOnly: true },
  { value: 'tokyo-night', label: 'Tokyo Night', darkOnly: true },
] as const
export type Palette = (typeof palettes)[number]['value']

export const THEME_STORAGE_KEY = 'token-splitwise-theme'
export const PALETTE_STORAGE_KEY = 'token-splitwise-palette'
const DARK_QUERY = '(prefers-color-scheme: dark)'

type ThemeContextValue = {
  theme: Theme
  resolvedTheme: ResolvedTheme
  setTheme: (theme: Theme) => void
  palette: Palette
  setPalette: (palette: Palette) => void
  forcedDark: boolean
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

function readStoredPalette(): Palette {
  const stored = storage()?.getItem(PALETTE_STORAGE_KEY)
  return palettes.find((p) => p.value === stored)?.value ?? 'mono'
}

function systemTheme(): ResolvedTheme {
  return window.matchMedia(DARK_QUERY).matches ? 'dark' : 'light'
}

export function ThemeProvider({ children }: { children: React.ReactNode }) {
  const [theme, setThemeState] = useState<Theme>(readStoredTheme)
  const [palette, setPaletteState] = useState<Palette>(readStoredPalette)
  const [system, setSystem] = useState<ResolvedTheme>(systemTheme)
  const forcedDark = palettes.some((p) => p.value === palette && p.darkOnly)
  const resolvedTheme = forcedDark
    ? 'dark'
    : theme === 'system'
      ? system
      : theme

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

  const setTheme = (next: Theme) => {
    storage()?.setItem(THEME_STORAGE_KEY, next)
    setThemeState(next)
  }

  const setPalette = (next: Palette) => {
    storage()?.setItem(PALETTE_STORAGE_KEY, next)
    setPaletteState(next)
  }

  return (
    <ThemeContext
      value={{
        theme,
        resolvedTheme,
        setTheme,
        palette,
        setPalette,
        forcedDark,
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
