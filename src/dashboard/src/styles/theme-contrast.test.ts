import { describe, expect, test } from 'bun:test'

type Tokens = Map<string, string>

const TEXT = 4.5
const GRAPHIC = 3
const STATUS = ['success', 'warning', 'info', 'destructive']
const CHARTS = ['chart-1', 'chart-2', 'chart-3', 'chart-4', 'chart-5']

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
    for (const surface of ['background', 'card', 'popover', 'muted']) {
      list.set(`${ink} on ${surface}`, TEXT)
    }
  }
  for (const surface of ['background', 'card']) {
    for (const ink of STATUS) list.set(`${ink} on ${surface}`, TEXT)
    list.set(`ring on ${surface}`, GRAPHIC)
  }
  for (const ink of CHARTS) list.set(`${ink} on background`, GRAPHIC)
  return list
}

const css = await Bun.file(new URL('./theme.css', import.meta.url)).text()
const variants = parseVariants(css)
const colourKeys = [...variants.get(':root')!.keys()].filter(
  (key) => key !== 'radius'
)

describe('theme token contrast', () => {
  test('the parser and formula match known WCAG values', () => {
    expect(contrast('#ffffff', '#000000')).toBeCloseTo(21, 5)
    expect(contrast('#767676', '#ffffff')).toBeCloseTo(4.54, 2)
    expect(variants.size).toBe(12)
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
})
