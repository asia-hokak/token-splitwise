import { expect, test } from 'bun:test'
import { themeFileName, themeStylesheets } from './themes.ts'

test('every desktop and terminal theme gets a stylesheet; Mono does not', () => {
  const ids = [...themeStylesheets().keys()]
  expect(ids.length).toBe(45 + 32)
  expect(ids.filter((id) => id.startsWith('tui-')).length).toBe(32)
  expect(ids.includes('oc-2') && ids.includes('tui-opencode')).toBe(true)
  expect(ids.includes('mono')).toBe(false)
})

test('a stylesheet is named by its id and content, under assets/', () => {
  expect(themeFileName('oc-2', 'a')).toMatch(
    /^assets\/themes\/oc-2-[0-9a-f]{8}\.css$/
  )
  expect(themeFileName('oc-2', 'a')).not.toBe(themeFileName('oc-2', 'b'))
})
