import { expect, test } from 'bun:test'
import {
  themeFileName,
  themeFiles,
  themeInitScript,
  themesModule,
} from './themes.ts'

const files = themeFiles()

test('every terminal and desktop theme gets a stylesheet; Mono does not', () => {
  const ids = files.map((file) => file.id)
  expect(ids.length).toBe(32 + 45)
  expect(new Set(ids).size).toBe(ids.length)
  expect(ids.filter((id) => id.startsWith('tui-')).length).toBe(32)
  expect(ids.includes('mono')).toBe(false)
})

test('pickers list OpenCode first in each group, then by label', () => {
  const terminal = files.filter((file) => file.group === 'terminal')
  const desktop = files.filter((file) => file.group === 'desktop')
  expect(files.indexOf(desktop[0]!)).toBe(terminal.length)
  expect([terminal[0]?.id, desktop[0]?.id]).toEqual(['tui-opencode', 'oc-2'])
  for (const group of [terminal, desktop]) {
    const rest = group.slice(1).map((file) => file.label)
    expect(rest).toEqual([...rest].sort((a, b) => a.localeCompare(b)))
  }
})

test('a stylesheet is named by its id and content, under assets/', () => {
  expect(themeFileName('oc-2', 'a')).toMatch(
    /^assets\/themes\/oc-2-[0-9a-f]{8}\.css$/
  )
  expect(themeFileName('oc-2', 'a')).not.toBe(themeFileName('oc-2', 'b'))
})

test('theme-init.js and the app get the same id → URL table', () => {
  const script = themeInitScript(files)
  const table = JSON.parse(/var files = (\{.*?\})\n/.exec(script)![1]!)
  const module = themesModule(files)
  const themes = JSON.parse(/export const themes = (.*)\n/.exec(module)![1]!)
  expect(Object.keys(table)).toEqual(files.map((file) => file.id))
  for (const theme of themes) expect(table[theme.id]).toBe(theme.href)
  expect(table['oc-2']).toMatch(/^\/assets\/themes\/oc-2-[0-9a-f]{8}\.css$/)
})
