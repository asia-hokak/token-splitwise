export type Tokens = Map<string, string>

export const TEXT = 4.5
export const GRAPHIC = 3
const STATUS = ['success', 'warning', 'info', 'destructive']
const CHARTS = ['chart-1', 'chart-2', 'chart-3', 'chart-4', 'chart-5']
export const FOCUS_SURFACES = ['background', 'card', 'popover']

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

export function over(ink: string, alpha: number, surface: string) {
  const [i, s] = [rgb(ink), rgb(surface)]
  const channel = (k: number) =>
    Math.round((i[k]! * alpha + s[k]! * (1 - alpha)) * 255)
      .toString(16)
      .padStart(2, '0')
  return `#${[0, 1, 2].map(channel).join('')}`
}

export function contrast(a: string, b: string) {
  const [hi, lo] = [luminance(a), luminance(b)].sort((x, y) => y - x)
  return (hi! + 0.05) / (lo! + 0.05)
}

// Every "ink on surface" pair the UI draws, with its WCAG minimum.
export function pairs(tokens: Tokens) {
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
