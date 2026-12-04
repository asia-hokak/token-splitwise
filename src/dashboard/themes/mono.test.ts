import { expect, test } from 'bun:test'
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { declarations } from './css.ts'
import { type Resolved, TUI_MAP, monoSelector } from './tui-mapping.ts'

const here = import.meta.dirname
const mono = JSON.parse(
  readFileSync(join(here, 'mono.json'), 'utf8')
) as Resolved
const css = readFileSync(join(here, 'generated/mono.css'), 'utf8')

test('mono.json holds exactly the tokens the mapping reads, in both modes', () => {
  const tokens = new Set(
    Object.values(TUI_MAP).flatMap((entry) =>
      typeof entry === 'string' ? [entry] : [entry.light, entry.dark]
    )
  )
  for (const mode of ['light', 'dark'] as const) {
    expect(mono[mode].mode).toBe(mode)
    expect(Object.keys(mono[mode].tokens).sort()).toEqual([...tokens].sort())
  }
})

test('Mono is black on white and white on black', () => {
  const light = declarations(css, monoSelector('light'))
  const dark = declarations(css, monoSelector('dark'))
  expect([
    light.get('--v2-background-bg-base'),
    light.get('--v2-text-text-base'),
  ]).toEqual(['#ffffff', '#000000'])
  expect([
    dark.get('--v2-background-bg-base'),
    dark.get('--v2-text-text-base'),
  ]).toEqual(['#000000', '#ffffff'])
})

// WCAG 2.2 relative luminance and contrast ratio.
function luminance(hex: string) {
  const [r, g, b] = [1, 3, 5].map((i) => {
    const c = parseInt(hex.slice(i, i + 2), 16) / 255
    return c <= 0.04045 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4
  })
  return 0.2126 * r! + 0.7152 * g! + 0.0722 * b!
}
function contrast(a: string, b: string) {
  const [hi, lo] = [luminance(a), luminance(b)].sort((x, y) => y - x)
  return (hi! + 0.05) / (lo! + 0.05)
}

const surfaces = [
  'v2-background-bg-base',
  'v2-background-bg-deep',
  'v2-background-bg-layer-01',
  'surface-raised-stronger-non-alpha',
]
const pairs: [string, string, number][] = [
  ...[
    'v2-text-text-base',
    'v2-text-text-muted',
    'text-strong',
    'text-base',
    'text-weak',
  ].flatMap((text) =>
    surfaces.map((surface): [string, string, number] => [text, surface, 4.5])
  ),
  ['v2-text-text-contrast', 'v2-background-bg-contrast', 4.5],
  ['text-on-brand-base', 'surface-brand-base', 4.5],
  ['v2-border-border-focus', 'v2-background-bg-base', 3],
]

test.each(['light', 'dark'] as const)(
  'Mono %s meets WCAG AA contrast',
  (mode) => {
    const vars = declarations(css, monoSelector(mode))
    const failing = pairs
      .map(([fg, bg, min]) => ({
        fg,
        bg,
        ratio: contrast(vars.get(`--${fg}`)!, vars.get(`--${bg}`)!),
        min,
      }))
      .filter(({ ratio, min }) => ratio < min)
    expect(failing).toEqual([])
  }
)
