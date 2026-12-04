import { expect, test } from 'bun:test'
import { readdirSync } from 'node:fs'
import { join } from 'node:path'
import {
  resolveThemeVariant,
  themeToCss,
} from '../src/vendor/opencode-ui/src/theme/resolve.ts'
import {
  resolveThemeVariantV2,
  themeV2ToCss,
} from '../src/vendor/opencode-ui/src/theme/v2/resolve.ts'
import { declarations } from './css.ts'
import { desktopCss, desktopThemes } from './desktop.ts'

const themes = desktopThemes()

test('every vendored desktop theme is built, under its OpenCode id', () => {
  const files = readdirSync(
    join(import.meta.dirname, '../src/vendor/opencode-ui/src/theme/themes')
  ).map((file) => file.replace(/\.json$/, ''))
  expect(themes.map((theme) => theme.id).sort()).toEqual(files.sort())
  expect(themes.length).toBe(45)
})

test.each(themes.map((theme) => [theme.id, theme] as const))(
  '%s: both modes hold exactly the declarations OpenCode writes',
  (id, theme) => {
    const css = desktopCss(theme)
    for (const mode of ['light', 'dark'] as const) {
      const isDark = mode === 'dark'
      const variant = theme[mode]
      // context.tsx getThemeCss, between "{" and "}".
      const body = `  color-scheme: ${mode};
  --text-mix-blend-mode: ${isDark ? 'plus-lighter' : 'multiply'};
  ${themeToCss(resolveThemeVariant(variant, isDark))}
  ${themeV2ToCss(resolveThemeVariantV2(variant, isDark))}
}`
      const selector = `:root[data-theme='${id}'][data-color-scheme='${mode}']`
      const block = css.slice(css.indexOf(selector))
      expect(block.startsWith(`${selector} {\n`)).toBe(true)
      const ours = block
        .slice(selector.length + 3)
        .replace(/^ {2}background-color: [^;]+;\n/m, '')
      expect(ours.startsWith(body)).toBe(true)
    }
  }
)

// oc-2's bg-deep is a var() onto one of its greys, which carries an alpha byte
// that context.tsx resolveRootHex drops.
function deep(tokens: Record<string, string>) {
  const ref = tokens['v2-background-bg-deep']!
  return tokens[ref.slice('var(--'.length, -1)]!.slice(0, 7)
}

test('the page background is the colour OpenCode paints <html> with', () => {
  const oc2 = themes.find((theme) => theme.id === 'oc-2')!
  const css = desktopCss(oc2)
  const background = (mode: 'light' | 'dark') =>
    declarations(
      css,
      `:root[data-theme='oc-2'][data-color-scheme='${mode}']`
    ).get('background-color')
  expect([background('light'), background('dark')]).toEqual([
    deep(resolveThemeVariantV2(oc2.light, false)),
    deep(resolveThemeVariantV2(oc2.dark, true)),
  ])
  expect([background('light'), background('dark')]).toEqual([
    '#fafafa',
    '#080808',
  ])
})
