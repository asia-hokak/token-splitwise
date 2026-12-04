import { describe, expect, test } from 'bun:test'
import {
  FOCUS_SURFACES,
  GRAPHIC,
  TEXT,
  type Tokens,
  contrast,
  over,
  pairs,
} from './contrast'

function parseVariants(css: string) {
  const variants = new Map<string, Tokens>()
  for (const [, selector = '', body = ''] of css.matchAll(
    /([^{}]+)\{([^{}]*)\}/g
  )) {
    const name = selector
      .replace(/\/\*[\s\S]*?\*\//g, '')
      .trim()
      .replace(/\s+/g, ' ')
    if (name.startsWith('@')) continue
    const tokens: Tokens = new Map()
    for (const [, key = '', value = ''] of body.matchAll(
      /--([\w-]+):\s*([^;]+);/g
    )) {
      tokens.set(key, value.trim())
    }
    variants.set(name, tokens)
  }
  return variants
}

const css = await Bun.file(new URL('./theme.css', import.meta.url)).text()
const indexCss = await Bun.file(new URL('./index.css', import.meta.url)).text()

type Ring = { source: string; token: string; alpha: number }

// Each focus ring and outline the UI draws, after index.css's overrides.
async function focusIndicators(tokens: Tokens) {
  const rings: Ring[] = []
  const outline = /@apply[^;]*\boutline-([a-z-]+)(?:\/(\d+))?/.exec(indexCss)
  if (!outline) throw new Error('index.css sets no global outline colour')
  rings.push({
    source: 'index.css outline',
    token: outline[1]!,
    alpha: Number(outline[2] ?? 100) / 100,
  })
  const overrides = [
    ...indexCss.matchAll(
      /([^{}]+)\{\s*--tw-ring-color:\s*var\(--([\w-]+)\);?\s*\}/g
    ),
  ]
  const src = new URL('..', import.meta.url).pathname
  for await (const file of new Bun.Glob('**/*.tsx').scan(src)) {
    if (file.includes('.test.')) continue
    const text = await Bun.file(src + file).text()
    for (const [cls = '', token = '', alpha] of text.matchAll(
      /(?:[a-z-]+:)*focus-visible:ring-([a-z-]+)(?:\/(\d+))?/g
    )) {
      if (!tokens.has(token)) continue
      const selector = `.${cls.replace(/[:/]/g, (c) => `\\${c}`)}:focus-visible`
      const override = overrides.find(([, selectors = '']) =>
        selectors
          .replace(/\/\*[\s\S]*?\*\//g, '')
          .split(',')
          .some((s) => s.trim() === selector)
      )
      rings.push(
        override
          ? { source: `${file} ${cls}`, token: override[2]!, alpha: 1 }
          : {
              source: `${file} ${cls}`,
              token,
              alpha: Number(alpha ?? 100) / 100,
            }
      )
    }
  }
  return rings
}
// OpenCode v2.4.1's GUI themes, in its own (alphabetical) order.
const OPENCODE_THEMES = [
  'amoled',
  'aura',
  'ayu',
  'carbonfox',
  'catppuccin',
  'catppuccin-frappe',
  'catppuccin-macchiato',
  'cobalt2',
  'cursor',
  'dracula',
  'everforest',
  'flexoki',
  'github',
  'gruvbox',
  'kanagawa',
  'lucent-orng',
  'material',
  'matrix',
  'mercury',
  'monokai',
  'nightowl',
  'nord',
  'oc-2',
  'one-dark',
  'onedarkpro',
  'orng',
  'osaka-jade',
  'palenight',
  'rosepine',
  'shadesofpurple',
  'solarized',
  'synthwave84',
  'tokyonight',
  'vercel',
  'vesper',
  'zenburn',
]
const variants = parseVariants(css)
const colourKeys = [...variants.get(':root')!.keys()].filter(
  (key) => key !== 'radius'
)

describe('theme token contrast', () => {
  test('the parser and formula match known WCAG values', () => {
    expect(contrast('#ffffff', '#000000')).toBeCloseTo(21, 5)
    expect(contrast('#767676', '#ffffff')).toBeCloseTo(4.54, 2)
    expect([TEXT, GRAPHIC]).toEqual([4.5, 3])
    expect(variants.size).toBe(2 + 2 * OPENCODE_THEMES.length)
  })

  // Order matters: a light [data-theme] block and :root tie on specificity, so
  // every theme has to come after :root to win.
  test('Mono comes first, then each OpenCode theme as light and dark', () => {
    expect([...variants.keys()]).toEqual([
      ':root',
      '.dark',
      ...OPENCODE_THEMES.flatMap((id) => [
        `[data-theme='${id}']`,
        `[data-theme='${id}'].dark`,
      ]),
    ])
  })

  test('every variant defines every colour token, including the overlay', () => {
    expect(colourKeys).toContain('overlay')
    for (const [name, tokens] of variants) {
      const missing = colourKeys.filter((key) => !tokens.has(key))
      expect({ name, missing }).toEqual({ name, missing: [] })
    }
  })

  test('every colour token is exposed to Tailwind', () => {
    const exposed = css.slice(css.indexOf('@theme inline'))
    const unexposed = colourKeys.filter(
      (key) => !exposed.includes(`--color-${key}: var(--${key});`)
    )
    expect(unexposed).toEqual([])
  })

  test('every semantic pair meets its WCAG threshold', () => {
    const failures: string[] = []
    for (const [name, tokens] of variants) {
      for (const [pair, min] of pairs(tokens)) {
        const [ink = '', surface = ''] = pair.split(' on ')
        const ratio = contrast(tokens.get(ink)!, tokens.get(surface)!)
        if (ratio < min)
          failures.push(`${name} ${pair}: ${ratio.toFixed(2)} < ${min}`)
      }
    }
    expect(failures).toEqual([])
  })

  test('every focus ring and outline meets 3:1 on the surfaces it sits on', async () => {
    const failures: string[] = []
    for (const [name, tokens] of variants) {
      for (const ring of await focusIndicators(tokens)) {
        for (const surface of FOCUS_SURFACES) {
          const base = tokens.get(surface)!
          const ink = over(tokens.get(ring.token)!, ring.alpha, base)
          const ratio = contrast(ink, base)
          if (ratio < GRAPHIC)
            failures.push(
              `${name} ${ring.source} on ${surface}: ${ratio.toFixed(2)}`
            )
        }
      }
    }
    expect(failures).toEqual([])
  })
})
