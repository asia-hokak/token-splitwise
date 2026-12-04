import { createHash } from 'node:crypto'
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import type { Plugin } from 'vite'
import { type CatalogTheme, themeCatalog } from '../themes/catalog.ts'

const THEME_INIT = join(import.meta.dirname, '../src/theme/theme-init.js')
const MARKER = 'var files = THEME_FILES'
export const VIRTUAL = 'virtual:themes'

// Content-hashed, so the server can cache them like every file in assets/.
export function themeFileName(id: string, css: string) {
  const hash = createHash('sha256').update(css).digest('hex').slice(0, 8)
  return `assets/themes/${id}-${hash}.css`
}

export function themeFiles(catalog: CatalogTheme[] = themeCatalog()) {
  return catalog.map((theme) => ({
    ...theme,
    fileName: themeFileName(theme.id, theme.css),
  }))
}

type ThemeFile = ReturnType<typeof themeFiles>[number]

export function themeInitScript(files: ThemeFile[]) {
  const source = readFileSync(THEME_INIT, 'utf8')
  if (!source.includes(MARKER))
    throw new Error(`${THEME_INIT} no longer has "${MARKER}"`)
  const table = Object.fromEntries(
    files.map((file) => [file.id, `/${file.fileName}`])
  )
  return source.replace(MARKER, `var files = ${JSON.stringify(table)}`)
}

// The theme list the app imports as "virtual:themes"; Mono is not in it.
export function themesModule(files: ThemeFile[]) {
  const themes = files.map(({ id, label, group, fileName }) => ({
    id,
    label,
    group,
    href: `/${fileName}`,
  }))
  return `export const themes = ${JSON.stringify(themes)}\n`
}

export function opencodeThemes(): Plugin {
  let files: ThemeFile[] = []
  return {
    name: 'opencode-themes',
    buildStart() {
      files = themeFiles()
    },
    resolveId(id) {
      if (id === VIRTUAL) return `\0${VIRTUAL}`
    },
    load(id) {
      if (id === `\0${VIRTUAL}`) return themesModule(files)
    },
    configureServer(server) {
      files = themeFiles()
      server.middlewares.use((req, res, next) => {
        const path = req.url?.split('?')[0]
        const css = files.find((file) => `/${file.fileName}` === path)
        if (path === '/theme-init.js') {
          res.setHeader('Content-Type', 'text/javascript')
          res.end(themeInitScript(files))
        } else if (css) {
          res.setHeader('Content-Type', 'text/css')
          res.end(css.css)
        } else next()
      })
    },
    generateBundle() {
      for (const file of files)
        this.emitFile({
          type: 'asset',
          fileName: file.fileName,
          source: file.css,
        })
      this.emitFile({
        type: 'asset',
        fileName: 'theme-init.js',
        source: themeInitScript(files),
      })
    },
  }
}
