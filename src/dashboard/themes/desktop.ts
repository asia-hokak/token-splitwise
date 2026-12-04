// OpenCode's desktop themes, resolved at build time by OpenCode's own
// resolver (vendored, unchanged). OpenCode's ThemeProvider writes the same
// declarations into an inline <style> at run time (getThemeCss in
// packages/ui/src/theme/context.tsx), which the dashboard's CSP blocks.
import { readFileSync, readdirSync } from 'node:fs'
import { join } from 'node:path'
import {
  resolveThemeVariant,
  themeToCss,
} from '../src/vendor/opencode-ui/src/theme/resolve.ts'
import type { DesktopTheme } from '../src/vendor/opencode-ui/src/theme/types.ts'
import {
  resolveThemeVariantV2,
  themeV2ToCss,
} from '../src/vendor/opencode-ui/src/theme/v2/resolve.ts'

const DIR = join(
  import.meta.dirname,
  '../src/vendor/opencode-ui/src/theme/themes'
)

export function desktopThemes(): DesktopTheme[] {
  return readdirSync(DIR)
    .filter((file) => file.endsWith('.json'))
    .sort()
    .map((file) => JSON.parse(readFileSync(join(DIR, file), 'utf8')))
}

// context.tsx resolveRootHex: OpenCode paints <html> with this colour.
function rootHex(tokens: Record<string, string>, fallback: string) {
  let current = tokens['v2-background-bg-deep']
  for (let i = 0; i < 6 && current?.startsWith('var(--'); i++)
    current = tokens[current.slice(6, -1)]
  if (current && /^#[0-9a-fA-F]{6,8}$/.test(current)) return current.slice(0, 7)
  return fallback
}

export function desktopCss(theme: DesktopTheme) {
  return (['light', 'dark'] as const)
    .map((mode) => {
      const isDark = mode === 'dark'
      const variant = isDark ? theme.dark : theme.light
      const v2Tokens = resolveThemeVariantV2(variant, isDark)
      const css = themeToCss(resolveThemeVariant(variant, isDark))
      const v2 = themeV2ToCss(v2Tokens)
      const background = rootHex(v2Tokens, isDark ? '#080808' : '#fafafa')
      return `:root[data-theme='${theme.id}'][data-color-scheme='${mode}'] {
  color-scheme: ${mode};
  --text-mix-blend-mode: ${isDark ? 'plus-lighter' : 'multiply'};
  background-color: ${background};
  ${css}
  ${v2}
}`
    })
    .join('\n\n')
}
