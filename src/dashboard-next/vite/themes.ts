import { createHash } from 'node:crypto'
import { readFileSync, readdirSync } from 'node:fs'
import { join } from 'node:path'
import type { Plugin } from 'vite'
import { desktopCss, desktopThemes } from '../themes/desktop.ts'

const GENERATED = join(import.meta.dirname, '../themes/generated')

// Every theme but Mono, which ships in the main stylesheet: id → CSS.
export function themeStylesheets(): Map<string, string> {
  const sheets = new Map<string, string>()
  for (const theme of desktopThemes())
    sheets.set(theme.id, desktopCss(theme) + '\n')
  for (const file of readdirSync(GENERATED).sort())
    if (file.startsWith('tui-'))
      sheets.set(
        file.replace(/\.css$/, ''),
        readFileSync(join(GENERATED, file), 'utf8')
      )
  return sheets
}

// Content-hashed, so the server can cache them like every file in assets/.
export function themeFileName(id: string, css: string) {
  const hash = createHash('sha256').update(css).digest('hex').slice(0, 8)
  return `assets/themes/${id}-${hash}.css`
}

export function opencodeThemes(): Plugin {
  return {
    name: 'opencode-themes',
    apply: 'build',
    generateBundle() {
      for (const [id, source] of themeStylesheets())
        this.emitFile({
          type: 'asset',
          fileName: themeFileName(id, source),
          source,
        })
    },
  }
}
