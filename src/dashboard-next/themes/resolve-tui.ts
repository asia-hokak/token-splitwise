// Resolves every vendored terminal theme with OpenCode's own code and writes
// the colour of each token, as the terminal paints it, to a JSON file.
// Run only through resolve-tui.sh, inside a private network namespace.
// Usage: bun resolve-tui.ts <scratch-dir> <tui assets dir> <out.json>
import { readdirSync } from 'node:fs'
import { basename, join } from 'node:path'

const links = Bun.spawnSync(['ip', '-o', 'link']).stdout.toString().trim()
if (links.split('\n').length !== 1 || !links.includes(': lo:')) {
  console.error('refusing: not inside a private netns (run under unshare -rn)')
  process.exit(3)
}

type Rgba = { toInts(): [number, number, number, number] }
type Mode = 'light' | 'dark'

const [work, assets, out] = Bun.argv.slice(2)
if (!work || !assets || !out)
  throw new Error('usage: bun resolve-tui.ts <scratch-dir> <assets> <out.json>')

// OpenCode's TUI loads themes through these two modules.
const { parseTheme } = await import(
  join(work, 'packages/tui/src/theme/index.ts')
)
const { resolveThemeDocument, themeModes } = await import(
  join(work, 'packages/theme/src/tui/index.ts')
)

const isRgba = (value: unknown): value is Rgba =>
  typeof value === 'object' &&
  value !== null &&
  typeof (value as Rgba).toInts === 'function'

function hex(colour: Rgba) {
  const [r, g, b, a] = colour.toInts()
  const bytes = a === 255 ? [r, g, b] : [r, g, b, a]
  return '#' + bytes.map((byte) => byte.toString(16).padStart(2, '0')).join('')
}

// Every colour in the resolved tree, keyed by its dotted path. Functions
// (state, source, increase, decrease, surface) are not colours.
function flatten(node: unknown, path: string, into: Record<string, string>) {
  if (isRgba(node)) into[path] = hex(node)
  else if (typeof node === 'object' && node !== null)
    for (const [key, value] of Object.entries(node))
      flatten(value, path ? `${path}.${key}` : key, into)
  return into
}

const files = [
  ...readdirSync(assets)
    .filter((file) => file.endsWith('.json'))
    .map((file) => join(assets, file)),
  ...readdirSync(join(assets, 'v2')).map((file) => join(assets, 'v2', file)),
].sort((a, b) => basename(a).localeCompare(basename(b)))

const themes: Record<string, unknown> = {}
for (const file of files) {
  const name = basename(file, '.json')
  const source = await Bun.file(file).json()
  // packages/tui/src/context/theme.tsx loadTheme. The "new-designs"
  // experiment is on unless the user's config turns it off
  // (packages/tui/src/config/index.tsx).
  const document = parseTheme(source, name, { newDesigns: true })
  const modes: Mode[] = [...themeModes(document)]
  const resolved: Record<string, unknown> = { modes }
  for (const requested of ['light', 'dark'] as const) {
    const mode = modes.includes(requested) ? requested : (modes[0] ?? requested)
    const theme = resolveThemeDocument(document, mode)
    const tokens = flatten(theme, '', {})
    // Dialogs paint the "dialog" surface view. Only the tokens it changes
    // are kept, as "@dialog.<token>".
    const dialog = flatten(theme.surface('dialog'), '', {})
    for (const [token, colour] of Object.entries(dialog))
      if (tokens[token] !== colour) tokens[`@dialog.${token}`] = colour
    resolved[requested] = { mode, tokens }
  }
  themes[name] = resolved
}

const result = {
  opencode: {
    tag: 'v2.4.4',
    commit: '5b84793faccfc258d866080ae3d9bdc3586c6ae9',
  },
  newDesigns: true,
  themes,
}
await Bun.write(out, JSON.stringify(result, null, 2) + '\n')
console.log(`${files.length} themes -> ${out}`)
