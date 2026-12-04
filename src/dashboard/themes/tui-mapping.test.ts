import { describe, expect, test } from 'bun:test'
import { readFileSync, readdirSync } from 'node:fs'
import { join } from 'node:path'
import { resolveThemeVariant } from '../src/vendor/opencode-ui/src/theme/resolve.ts'
import { resolveThemeVariantV2 } from '../src/vendor/opencode-ui/src/theme/v2/resolve.ts'
import { declarations } from './css.ts'
import { desktopThemes } from './desktop.ts'
import { generated } from './generate.ts'
import {
  type Mode,
  OPENCODE_CONSTANTS,
  type Resolved,
  TUI_MAP,
  tuiSelector,
} from './tui-mapping.ts'

const here = import.meta.dirname
const resolved = JSON.parse(
  readFileSync(join(here, 'tui-resolved.json'), 'utf8')
) as {
  themes: Record<string, Resolved>
}
const themes = Object.entries(resolved.themes)
const files = generated()
const modes = ['light', 'dark'] as const

test('the committed stylesheets are what the mapping makes of the resolved tokens', () => {
  const committed = new Map(
    readdirSync(join(here, 'generated')).map((file) => [
      file,
      readFileSync(join(here, 'generated', file), 'utf8'),
    ])
  )
  expect([...committed.keys()].sort()).toEqual([...files.keys()].sort())
  for (const [file, css] of files)
    expect({ file, same: committed.get(file) === css }).toEqual({
      file,
      same: true,
    })
})

test('there is one theme per vendored terminal theme file', () => {
  const assets = join(here, '../src/vendor/opencode-tui-themes/assets')
  const names = [...readdirSync(assets), ...readdirSync(join(assets, 'v2'))]
    .filter((file) => file.endsWith('.json'))
    .map((file) => file.replace(/\.json$/, ''))
  expect(themes.map(([id]) => id).sort()).toEqual(names.sort())
  expect(themes.length).toBe(32)
})

// Independent of tui-mapping.ts's lookup: the token, else for "@dialog." the
// token it overrides.
function expected(tokens: Record<string, string>, token: string) {
  if (token in tokens) return tokens[token]
  if (token.startsWith('@dialog.')) return tokens[token.replace('@dialog.', '')]
  return undefined
}

describe.each(themes)('tui-%s', (id, theme) => {
  test.each(modes)(
    '%s: every value is the resolved token the mapping names',
    (requested) => {
      const { mode, tokens } = theme[requested]
      const vars = declarations(
        files.get(`tui-${id}.css`)!,
        tuiSelector(id)(requested)
      )
      expect(vars.get('color-scheme')).toBe(mode)
      for (const [name, entry] of Object.entries(TUI_MAP)) {
        const token = typeof entry === 'string' ? entry : entry[mode]
        const want = expected(tokens, token)
        expect({ name, value: vars.get(`--${name}`) }).toEqual({
          name,
          value: want,
        })
      }
      for (const [name, value] of Object.entries(OPENCODE_CONSTANTS[mode]))
        expect(vars.get(`--${name}`)).toBe(value)
    }
  )
})

test('a theme with one palette paints it for both modes, as the TUI does', () => {
  const aura = resolved.themes.aura!
  expect(aura.modes).toEqual(['dark'])
  const light = declarations(
    files.get('tui-aura.css')!,
    tuiSelector('aura')('light')
  )
  const dark = declarations(
    files.get('tui-aura.css')!,
    tuiSelector('aura')('dark')
  )
  expect(light.get('color-scheme')).toBe('dark')
  expect(light).toEqual(dark)
})

// What the real v2.4.4 TUI painted, read from terminal captures.
type Colours = Record<
  'page' | 'panel' | 'text' | 'muted' | 'interactive' | 'dialog',
  string | undefined
>
const painted: [string, Mode, Colours][] = [
  [
    'opencode',
    'dark',
    {
      page: '#080808',
      panel: '#202020',
      text: '#ffffff',
      muted: '#808080',
      interactive: '#7699fe',
      dialog: '#141414',
    },
  ],
  [
    'opencode',
    'light',
    {
      page: '#ffffff',
      panel: '#eeeeee',
      text: '#101010',
      muted: '#808080',
      interactive: '#6c8ffe',
      dialog: '#fafafa',
    },
  ],
  [
    'tokyonight',
    'dark',
    {
      page: '#1a1b26',
      panel: '#2a2b3c',
      text: '#c8d3f5',
      muted: '#828bb8',
      interactive: '#82aaff',
      dialog: '#202230',
    },
  ],
  [
    'tokyonight',
    'light',
    {
      page: '#e1e2e7',
      panel: '#d4d5da',
      text: '#3760bf',
      muted: '#8990a3',
      interactive: '#2e7de9',
      dialog: '#dcdee3',
    },
  ],
]

test.each(painted)(
  'tui-%s %s shows the colours the terminal painted',
  (id, mode, colours) => {
    const vars = declarations(
      files.get(`tui-${id}.css`)!,
      tuiSelector(id)(mode)
    )
    expect({
      page: vars.get('--v2-background-bg-base'),
      panel: vars.get('--v2-background-bg-layer-01'),
      text: vars.get('--v2-text-text-base'),
      muted: vars.get('--v2-text-text-muted'),
      interactive: vars.get('--v2-background-bg-contrast'),
      dialog: vars.get('--surface-raised-stronger-non-alpha'),
    }).toEqual(colours)
  }
)

// Every CSS variable the vendored packages/ui code reads.
function read() {
  const names = new Set<string>()
  const walk = (dir: string): void => {
    for (const entry of readdirSync(dir, { withFileTypes: true })) {
      const path = join(dir, entry.name)
      if (entry.isDirectory()) walk(path)
      else if (/\.(css|tsx?)$/.test(entry.name))
        for (const [, name] of readFileSync(path, 'utf8').matchAll(
          /var\(--([\w-]+)/g
        ))
          names.add(name!)
    }
  }
  walk(join(here, '../src/vendor/opencode-ui/src'))
  return names
}

const produced = new Set(
  desktopThemes().flatMap((theme) =>
    modes.flatMap((mode) => [
      ...Object.keys(resolveThemeVariant(theme[mode], mode === 'dark')),
      ...Object.keys(resolveThemeVariantV2(theme[mode], mode === 'dark')),
    ])
  )
)

test('every resolver variable the vendored packages/ui code reads is set', () => {
  const set = new Set([
    ...Object.keys(TUI_MAP),
    ...Object.keys(OPENCODE_CONSTANTS.light),
  ])
  const missing = [...read()].filter(
    (name) => produced.has(name) && !set.has(name)
  )
  expect(missing).toEqual([])
})

test('no variable is set that OpenCode leaves undefined', () => {
  const set = [
    ...Object.keys(TUI_MAP),
    ...Object.keys(OPENCODE_CONSTANTS.light),
  ]
  expect(set.filter((name) => !produced.has(name))).toEqual([])
})
