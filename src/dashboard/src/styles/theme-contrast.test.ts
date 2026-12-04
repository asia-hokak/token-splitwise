import { describe, expect, test } from 'bun:test'

type Tokens = Map<string, string>

const TEXT = 4.5
const GRAPHIC = 3
const STATUS = ['success', 'warning', 'info', 'destructive']
const CHARTS = ['chart-1', 'chart-2', 'chart-3', 'chart-4', 'chart-5']
const FOCUS_SURFACES = ['background', 'card', 'popover']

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

function rgb(value: string) {
  const hex = /^#([0-9a-f]{6})$/i.exec(value)?.[1]
  if (!hex) throw new Error(`unsupported colour ${value}`)
  return [0, 2, 4].map((i) => parseInt(hex.slice(i, i + 2), 16) / 255)
}

function luminance(value: string) {
  const [r = 0, g = 0, b = 0] = rgb(value).map((c) =>
    c <= 0.04045 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4
  )
  return 0.2126 * r + 0.7152 * g + 0.0722 * b
}

function over(ink: string, alpha: number, surface: string) {
  const [i, s] = [rgb(ink), rgb(surface)]
  const channel = (k: number) =>
    Math.round((i[k]! * alpha + s[k]! * (1 - alpha)) * 255)
      .toString(16)
      .padStart(2, '0')
  return `#${[0, 1, 2].map(channel).join('')}`
}

function contrast(a: string, b: string) {
  const [hi, lo] = [luminance(a), luminance(b)].sort((x, y) => y - x)
  return (hi! + 0.05) / (lo! + 0.05)
}

function pairs(tokens: Tokens) {
  const list = new Map<string, number>()
  for (const key of tokens.keys()) {
    const base = key.replace(/-foreground$/, '')
    if (base !== key && tokens.has(base)) list.set(`${key} on ${base}`, TEXT)
  }
  for (const ink of ['foreground', 'muted-foreground']) {
    for (const surface of [
      'background',
      'card',
      'popover',
      'muted',
      'accent',
    ]) {
      list.set(`${ink} on ${surface}`, TEXT)
    }
  }
  list.set('muted-foreground on sidebar', TEXT)
  list.set('background on foreground', TEXT)
  for (const surface of FOCUS_SURFACES) {
    for (const ink of STATUS) list.set(`${ink} on ${surface}`, TEXT)
    list.set(`ring on ${surface}`, GRAPHIC)
  }
  list.set('sidebar-ring on sidebar', GRAPHIC)
  list.set('ring on accent', GRAPHIC)
  for (const ink of CHARTS) list.set(`${ink} on background`, GRAPHIC)
  return list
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
const variants = parseVariants(css)
const colourKeys = [...variants.get(':root')!.keys()].filter(
  (key) => key !== 'radius'
)

describe('theme token contrast', () => {
  test('the parser and formula match known WCAG values', () => {
    expect(contrast('#ffffff', '#000000')).toBeCloseTo(21, 5)
    expect(contrast('#767676', '#ffffff')).toBeCloseTo(4.54, 2)
    expect(variants.size).toBe(10)
  })

  // Order matters: [data-theme='catppuccin'] and :root tie on specificity, so
  // Latte has to come after :root to win.
  test('every theme block keeps its exact selector list and order', () => {
    const selectorLists = [...variants.keys()].map((name) =>
      name.split(',').map((selector) => selector.trim())
    )
    expect(selectorLists).toEqual([
      [':root'],
      ['.dark'],
      ["[data-theme='catppuccin']"],
      ["[data-theme='catppuccin'].dark"],
      [
        "[data-theme='catppuccin-frappe']",
        "[data-theme='catppuccin-frappe'].dark",
      ],
      [
        "[data-theme='catppuccin-macchiato']",
        "[data-theme='catppuccin-macchiato'].dark",
      ],
      ["[data-theme='one-dark']", "[data-theme='one-dark'].dark"],
      ["[data-theme='nord']", "[data-theme='nord'].dark"],
      ["[data-theme='dracula']", "[data-theme='dracula'].dark"],
      ["[data-theme='tokyo-night']", "[data-theme='tokyo-night'].dark"],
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
