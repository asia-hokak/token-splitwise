import type { components } from '@token-splitwise/sdk'
import { type OpenCodeTheme, palettes } from '@/components/theme-provider'

type Preferences = components['schemas']['Preferences']

// OpenCode's GUI ids are our palette ids. "opencode" is TUI-only and closest
// to oc-2; any id we have no palette for gives the mode alone.
export function openCodeTheme({
  theme,
  mode,
}: Pick<Preferences, 'theme' | 'mode'>): OpenCodeTheme {
  const id = theme === 'opencode' ? 'oc-2' : theme
  const palette = palettes.find((p) => p.value === id)?.value ?? null
  return {
    palette,
    mode: mode === 'light' || mode === 'dark' ? mode : null,
    themeAvailable: theme === null || palette !== null,
  }
}
