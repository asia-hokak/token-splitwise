// Generates the OpenCode palette blocks of src/styles/theme.css from OpenCode's
// own GUI themes: https://github.com/anomalyco/opencode tag v2.4.1, commit
// 6f05140, MIT, "Copyright (c) 2025 opencode"; see THIRD_PARTY_NOTICES.md.
//
// Rerun from the repository root:
//   git clone --depth 1 --branch v2.4.1 https://github.com/anomalyco/opencode tmp/ref/opencode
//   bun src/dashboard/scripts/opencode-themes.ts [clone] [adjustments.md]
// It rewrites every [data-theme] block of theme.css, keeps Mono (:root/.dark)
// and the rest of the file as they are, and logs each contrast fix. Then run
// the dashboard tests.
//
// This is not the .reference generator the UI guideline says never to rerun;
// it is its own committed tool. OpenCode's resolve.ts, v2/resolve.ts and
// color.ts are loaded from the clone at run time and run unchanged; only the
// token map, the chart rule and the contrast fix below are ours.
import { existsSync } from 'node:fs'
import { type Tokens, contrast, pairs } from '../src/styles/contrast'

type Oklch = { l: number; c: number; h: number }
type Variant = { palette: Record<string, string> }
type Theme = { id: string; light: Variant; dark: Variant }
type Resolve = (variant: Variant, isDark: boolean) => Record<string, unknown>

const repo = new URL('../../..', import.meta.url).pathname
const [
  clone = `${repo}tmp/ref/opencode`,
  logPath = `${repo}tmp/opencode-themes/adjustments.md`,
] = Bun.argv.slice(2)
const src = `${clone}/packages/ui/src`
if (!existsSync(`${src}/theme/resolve.ts`))
  throw new Error(
    `No OpenCode clone at ${clone}. From the repository root run:\n` +
      '  git clone --depth 1 --branch v2.4.1 https://github.com/anomalyco/opencode tmp/ref/opencode'
  )
const { resolveThemeVariant } = (await import(`${src}/theme/resolve.ts`)) as {
  resolveThemeVariant: Resolve
}
const { resolveThemeVariantV2 } = (await import(
  `${src}/theme/v2/resolve.ts`
)) as { resolveThemeVariantV2: Resolve }
const { hexToOklch, oklchToHex } = (await import(`${src}/theme/color.ts`)) as {
  hexToOklch: (hex: string) => Oklch
  oklchToHex: (c: Oklch) => string
}

// Our token → OpenCode GUI token (v2 where the GUI uses v2, v1 otherwise).
const MAP: Record<string, string> = {
  background: 'v2-background-bg-base',
  foreground: 'v2-text-text-base',
  card: 'v2-background-bg-base',
  'card-foreground': 'v2-text-text-base',
  popover: 'surface-raised-stronger-non-alpha',
  'popover-foreground': 'v2-text-text-base',
  primary: 'surface-brand-base',
  'primary-foreground': 'text-on-brand-base',
  secondary: 'v2-background-bg-layer-01',
  'secondary-foreground': 'v2-text-text-base',
  muted: 'v2-background-bg-layer-01',
  'muted-foreground': 'v2-text-text-muted',
  accent: 'v2-background-bg-layer-01',
  'accent-foreground': 'v2-text-text-base',
  destructive: 'v2-state-fg-danger',
  'destructive-foreground': 'v2-background-bg-base',
  success: 'v2-state-fg-success',
  'success-foreground': 'v2-background-bg-base',
  warning: 'v2-state-fg-warning',
  'warning-foreground': 'v2-background-bg-base',
  info: 'v2-state-fg-info',
  'info-foreground': 'v2-background-bg-base',
  border: 'v2-border-border-base',
  input: 'v2-border-border-base',
  // v2-border-border-focus is a pale halo in light mode (blue-500, under 3:1
  // in every light theme); icon-accent is the same ramp one step stronger.
  ring: 'v2-icon-icon-accent',
  sidebar: 'v2-background-bg-deep',
  'sidebar-foreground': 'v2-text-text-base',
  'sidebar-primary': 'surface-brand-base',
  'sidebar-primary-foreground': 'text-on-brand-base',
  'sidebar-accent': 'v2-background-bg-layer-01',
  'sidebar-accent-foreground': 'v2-text-text-base',
  'sidebar-border': 'v2-border-border-base',
  'sidebar-ring': 'v2-icon-icon-accent',
  overlay: 'v2-overlay-simple-overlay-scrim',
}

// Charts: the first five of these that are chromatic and at least a floor away
// from every colour already picked, using the widest floor that yields five.
// Themes reuse one colour for several syntax roles, so no fixed five slots
// stay distinct in all 72 variants.
const CHART_SOURCES = [
  'syntax-primitive',
  'syntax-string',
  'syntax-type',
  'syntax-property',
  'syntax-keyword',
  'syntax-constant',
  'markdown-heading',
  'markdown-link',
  'markdown-code',
  'markdown-emph',
  ...['blue', 'green', 'orange', 'red', 'cyan', 'purple', 'pink', 'yellow'].map(
    (hue) => `v2-${hue}-600`
  ),
]
const CHART_MIN_CHROMA = 0.04
// OKLab distances; 0.06 is the guideline's floor that needs a legend and labels.
const CHART_FLOORS = [0.1, 0.08, 0.06]

const STEP = 0.005

const staticVars = new Map<string, string>()
const colorsCss = await Bun.file(`${src}/styles/tokens/colors.css`).text()
for (const [, key = '', value = ''] of colorsCss.matchAll(
  /--([\w-]+):\s*([^;]+);/g
))
  staticVars.set(key, value.trim())

function resolveVariant(variant: Variant, isDark: boolean) {
  const vars = new Map(staticVars)
  for (const tokens of [
    resolveThemeVariant(variant, isDark),
    resolveThemeVariantV2(variant, isDark),
  ])
    for (const [key, value] of Object.entries(tokens))
      vars.set(key, String(value))
  const lookup = (name: string): string => {
    let value = vars.get(name)
    for (let i = 0; value && i < 20; i++) {
      const ref = /^var\(--([\w-]+)\)$/.exec(value)?.[1]
      if (!ref) return value
      value = vars.get(ref)
    }
    throw new Error(`cannot resolve --${name}`)
  }
  return lookup
}

function hex8(value: string) {
  const v = value.toLowerCase()
  if (/^#[0-9a-f]{6}$/.test(v)) return { hex: v, alpha: 1 }
  if (/^#[0-9a-f]{8}$/.test(v))
    return { hex: v.slice(0, 7), alpha: parseInt(v.slice(7), 16) / 255 }
  if (/^#[0-9a-f]{3}$/.test(v))
    return { hex: `#${[...v.slice(1)].map((c) => c + c).join('')}`, alpha: 1 }
  throw new Error(`unsupported colour ${value}`)
}

function flatten(ink: string, alpha: number, surface: string) {
  const [i, s] = [ink, surface].map((h) =>
    [1, 3, 5].map((k) => parseInt(h.slice(k, k + 2), 16))
  )
  return `#${[0, 1, 2]
    .map((k) =>
      Math.round(i![k]! * alpha + s![k]! * (1 - alpha))
        .toString(16)
        .padStart(2, '0')
    )
    .join('')}`
}

function rawTokens(lookup: (n: string) => string) {
  const background = hex8(lookup(MAP.background!))
  if (background.alpha !== 1) throw new Error('background is not opaque')
  const tokens: Tokens = new Map()
  for (const [ours, theirs] of Object.entries(MAP)) {
    const { hex, alpha } = hex8(lookup(theirs))
    if (ours === 'overlay') {
      tokens.set(
        ours,
        `${hex}${Math.round(alpha * 255)
          .toString(16)
          .padStart(2, '0')}`
      )
      continue
    }
    tokens.set(ours, alpha === 1 ? hex : flatten(hex, alpha, background.hex))
  }
  const candidates = CHART_SOURCES.map((source) => {
    const { hex, alpha } = hex8(lookup(source))
    return alpha === 1 ? hex : flatten(hex, alpha, background.hex)
  }).filter((colour) => hexToOklch(colour).c >= CHART_MIN_CHROMA)
  const pick = (floor: number) => {
    const picked: string[] = []
    for (const colour of candidates)
      if (
        picked.length < 5 &&
        picked.every((c) => distance(c, colour) >= floor)
      )
        picked.push(colour)
    return picked
  }
  const charts = CHART_FLOORS.map(pick).find((picked) => picked.length === 5)
  if (!charts) throw new Error('fewer than five distinct chart colours')
  charts.forEach((colour, i) => tokens.set(`chart-${i + 1}`, colour))
  return tokens
}

function distance(a: string, b: string) {
  const [x, y] = [a, b].map((hex) => {
    const { l, c, h } = hexToOklch(hex)
    const rad = (h * Math.PI) / 180
    return [l, c * Math.cos(rad), c * Math.sin(rad)]
  })
  return Math.hypot(...x!.map((v, i) => v - y![i]!))
}

// Inks on surfaces first: a status *-foreground is the background colour, so
// it passes on its fill as soon as the fill passes on the background.
const ordered = (tokens: Tokens) =>
  [...pairs(tokens)].sort(
    ([a], [b]) =>
      Number(/-foreground on /.test(a)) - Number(/-foreground on /.test(b))
  )

// The pair's ink is adjusted, except "background on foreground", where the
// background stays and the foreground moves.
const target = (ink: string, surface: string) =>
  ink === 'background' ? surface : ink

// One rule: walk OKLCH lightness away from the surface until the pair passes,
// hue kept, chroma kept unless the sRGB gamut forces it lower; if a bound is
// hit first, walk the other way from the raw value instead.
function step(value: string, surface: string, min: number) {
  const start = hexToOklch(value)
  const lighter = contrast('#ffffff', value) < contrast('#ffffff', surface)
  for (const dir of lighter ? [1, -1] : [-1, 1]) {
    for (let l = start.l; l >= 0 && l <= 1; l += dir * STEP) {
      const next = oklchToHex({ ...start, l })
      if (contrast(next, surface) >= min) return next
    }
  }
  throw new Error(`no lightness passes ${min} on ${surface}`)
}

type Fix = { token: string; raw: string; checks: Set<string> }

function adjust(tokens: Tokens) {
  const raw = new Map(tokens)
  const fixes = new Map<string, Fix>()
  for (let pass = 0; pass < 50; pass++) {
    let changed = false
    for (const [pair, min] of ordered(tokens)) {
      const [ink = '', surface = ''] = pair.split(' on ')
      if (contrast(tokens.get(ink)!, tokens.get(surface)!) >= min) continue
      const moving = target(ink, surface)
      const fixed = moving === ink ? surface : ink
      tokens.set(moving, step(tokens.get(moving)!, tokens.get(fixed)!, min))
      const fix = fixes.get(moving) ?? {
        token: moving,
        raw: raw.get(moving)!,
        checks: new Set(),
      }
      fix.checks.add(pair)
      fixes.set(moving, fix)
      changed = true
    }
    if (!changed) return { raw, fixes: [...fixes.values()] }
  }
  throw new Error('contrast adjustment did not settle')
}

function block(selector: string, tokens: Tokens) {
  const body = [...tokens].map(([k, v]) => `  --${k}: ${v};`).join('\n')
  return `${selector} {\n${body}\n}\n`
}

const ratio = (tokens: Tokens, pair: string) => {
  const [ink = '', surface = ''] = pair.split(' on ')
  return contrast(tokens.get(ink)!, tokens.get(surface)!).toFixed(2)
}

// Sorted by id, as OpenCode's context.tsx lists them.
const ids = [...new Bun.Glob('*.json').scanSync(`${src}/theme/themes`)]
  .map((file) => file.replace(/\.json$/, ''))
  .sort()
const css: string[] = []
const log: string[] = [
  '| theme | variant | token | raw | adjusted | failed check | before | after |',
  '|---|---|---|---|---|---|---|---|',
]
for (const id of ids) {
  const theme = (await Bun.file(
    `${src}/theme/themes/${id}.json`
  ).json()) as Theme
  if (theme.id !== id) throw new Error(`${id}.json declares id ${theme.id}`)
  for (const mode of ['light', 'dark'] as const) {
    const tokens = rawTokens(resolveVariant(theme[mode], mode === 'dark'))
    const { raw, fixes } = adjust(tokens)
    for (const fix of fixes)
      for (const check of fix.checks)
        log.push(
          `| ${id} | ${mode} | ${fix.token} | ${fix.raw} | ${tokens.get(fix.token)} | ${check} | ${ratio(raw, check)} | ${ratio(tokens, check)} |`
        )
    const selector =
      mode === 'light' ? `[data-theme='${id}']` : `[data-theme='${id}'].dark`
    css.push(block(selector, tokens))
  }
}

const themeCss = new URL('../src/styles/theme.css', import.meta.url).pathname
const current = await Bun.file(themeCss).text()
const start = current.search(/\/\* OpenCode's GUI themes|\[data-theme=/)
const end = current.indexOf('@theme inline')
if (start < 0 || end < start) throw new Error('theme.css has no palette region')
const banner =
  "/* OpenCode's GUI themes (OpenCode v2.4.1, MIT; see THIRD_PARTY_NOTICES.md), generated by scripts/opencode-themes.ts. Do not edit by hand. */\n"
await Bun.write(
  themeCss,
  current.slice(0, start) + banner + css.join('\n') + '\n' + current.slice(end)
)
await Bun.write(
  logPath,
  `# OpenCode theme contrast adjustments\n\nRule: step OKLCH lightness by ${STEP} away from the surface until the check passes; hue kept, chroma kept unless the sRGB gamut forces it lower.\n\n${log.join('\n')}\n`
)
console.log(
  `${ids.length} themes, ${css.length} blocks, ${log.length - 2} contrast fixes logged to ${logPath}`
)
