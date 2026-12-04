import { describe, expect, test } from 'bun:test'

// CIELAB lightness steps: about 1 is a just-noticeable difference. Catppuccin
// Latte's sidebar highlight (5.6) is the subtlest one shipped, so 5 is the floor.
const MIN_DELTA_L = 5

const css = await Bun.file(new URL('./theme.css', import.meta.url)).text()

function token(selector: string, name: string) {
  const block = css.split('}').find(
    (chunk) =>
      chunk
        .split('{')[0]
        ?.replace(/\/\*[\s\S]*?\*\//g, '')
        .trim() === selector
  )
  const value = new RegExp(`--${name}:\\s*(#[0-9a-f]{6});`, 'i').exec(
    block ?? ''
  )?.[1]
  if (!value) throw new Error(`${selector} has no --${name}`)
  return value
}

function lightness(hex: string) {
  const [r = 0, g = 0, b = 0] = [1, 3, 5]
    .map((i) => parseInt(hex.slice(i, i + 2), 16) / 255)
    .map((c) => (c <= 0.04045 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4))
  const y = 0.2126 * r + 0.7152 * g + 0.0722 * b
  return y > 216 / 24389 ? 116 * Math.cbrt(y) - 16 : (24389 / 27) * y
}

describe('Mono sidebar shows the current page', () => {
  test('lightness matches known CIELAB values', () => {
    expect(lightness('#ffffff')).toBeCloseTo(100, 1)
    expect(lightness('#000000')).toBe(0)
    expect(lightness('#777777')).toBeCloseTo(50.03, 1)
  })

  for (const selector of [':root', '.dark']) {
    test(`${selector} sidebar-accent stands out from the sidebar`, () => {
      const sidebar = lightness(token(selector, 'sidebar'))
      const accent = lightness(token(selector, 'sidebar-accent'))
      expect(Math.abs(sidebar - accent)).toBeGreaterThanOrEqual(MIN_DELTA_L)
    })
  }
})
