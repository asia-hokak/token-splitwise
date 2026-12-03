import { createContext, useContext, useEffect, useState } from 'react'

const themes = ['light', 'dark', 'system'] as const
type Theme = (typeof themes)[number]
type ResolvedTheme = Exclude<Theme, 'system'>

export const THEME_STORAGE_KEY = 'token-splitwise-theme'
const DARK_QUERY = '(prefers-color-scheme: dark)'

type ThemeContextValue = {
  resolvedTheme: ResolvedTheme
  setTheme: (theme: Theme) => void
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

function systemTheme(): ResolvedTheme {
  return window.matchMedia(DARK_QUERY).matches ? 'dark' : 'light'
}

export function ThemeProvider({ children }: { children: React.ReactNode }) {
  const [theme, setThemeState] = useState<Theme>(readStoredTheme)
  const [system, setSystem] = useState<ResolvedTheme>(systemTheme)
  const resolvedTheme = theme === 'system' ? system : theme

  useEffect(() => {
    const media = window.matchMedia(DARK_QUERY)
    const onChange = () => setSystem(media.matches ? 'dark' : 'light')
    media.addEventListener('change', onChange)
    return () => media.removeEventListener('change', onChange)
  }, [])

  // Latte is :root, Mocha is .dark (see styles/theme.css).
  useEffect(() => {
    const root = document.documentElement
    root.classList.toggle('dark', resolvedTheme === 'dark')
    root.style.colorScheme = resolvedTheme
  }, [resolvedTheme])

  const setTheme = (next: Theme) => {
    storage()?.setItem(THEME_STORAGE_KEY, next)
    setThemeState(next)
  }

  return (
    <ThemeContext value={{ resolvedTheme, setTheme }}>{children}</ThemeContext>
  )
}

export function useTheme() {
  const context = useContext(ThemeContext)
  if (!context)
    throw new Error('useTheme has to be used within <ThemeProvider>')
  return context
}
