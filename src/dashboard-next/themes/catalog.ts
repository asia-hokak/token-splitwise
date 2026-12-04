// Every theme but Mono, in the order the theme pickers list them: the
// terminal set, then the desktop set, each with OpenCode's own default first
// and the rest by label.
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { desktopCss, desktopThemes } from './desktop.ts'

export type ThemeGroup = 'terminal' | 'desktop'
export type CatalogTheme = {
  id: string
  label: string
  group: ThemeGroup
  css: string
}

const GENERATED = join(import.meta.dirname, 'generated')
const TERMINAL_ONLY: Record<string, string> = {
  opencode: 'OpenCode',
  'opencode-classic': 'OpenCode Classic',
}

function ordered(themes: CatalogTheme[], first: string) {
  return themes.sort((a, b) =>
    a.id === first ? -1 : b.id === first ? 1 : a.label.localeCompare(b.label)
  )
}

export function themeCatalog(): CatalogTheme[] {
  const desktop = desktopThemes()
  const labels = new Map(desktop.map((theme) => [theme.id, theme.name]))
  const resolved = JSON.parse(
    readFileSync(join(import.meta.dirname, 'tui-resolved.json'), 'utf8')
  ) as { themes: Record<string, unknown> }
  const terminal = Object.keys(resolved.themes).map((name) => {
    const label = TERMINAL_ONLY[name] ?? labels.get(name)
    if (!label) throw new Error(`no label for the terminal theme ${name}`)
    return {
      id: `tui-${name}`,
      label,
      group: 'terminal' as const,
      css: readFileSync(join(GENERATED, `tui-${name}.css`), 'utf8'),
    }
  })
  return [
    ...ordered(terminal, 'tui-opencode'),
    ...ordered(
      desktop.map((theme) => ({
        id: theme.id,
        label: theme.name,
        group: 'desktop' as const,
        css: desktopCss(theme) + '\n',
      })),
      'oc-2'
    ),
  ]
}
