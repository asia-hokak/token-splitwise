import { expect, test } from 'bun:test'
import { readFileSync, readdirSync } from 'node:fs'
import { join, relative } from 'node:path'

// text-primary on the page or dialog background is 4.45:1 on Latte, below AA's
// 4.5:1, so links use the auth pattern: text-foreground, underlined.
const PRIMARY_INK = /\btext-primary(?![\w-])/

// Each opening <Link …> or <a …> tag, up to the > outside any {…} expression.
function linkTags(source: string) {
  const tags: string[] = []
  for (const match of source.matchAll(/<(?:Link|a)(?=[\s>])/g)) {
    let depth = 0
    let end = match.index
    while (end < source.length) {
      const char = source[end]
      if (char === '{') depth++
      else if (char === '}') depth--
      else if (char === '>' && depth === 0) break
      end++
    }
    tags.push(source.slice(match.index, end + 1))
  }
  return tags
}

test('linkTags reads a multi-line tag and stops at its own >', () => {
  const tags = linkTags(
    "<Link\n  to='/x'\n  onClick={() => a > b}\n  className='text-primary'\n>\n<a href='/y'>"
  )
  expect(tags.length).toBe(2)
  expect(PRIMARY_INK.test(tags[0] ?? '')).toBe(true)
  expect(PRIMARY_INK.test(tags[1] ?? '')).toBe(false)
  expect(PRIMARY_INK.test("className='text-primary-foreground'")).toBe(false)
})

test('no link outside components/ui is drawn in text-primary', () => {
  const srcDir = import.meta.dir
  const offenders: string[] = []
  for (const file of readdirSync(srcDir, {
    recursive: true,
    encoding: 'utf8',
  })) {
    if (!file.endsWith('.tsx') || file.includes('.test.')) continue
    if (file.startsWith(join('components', 'ui'))) continue
    const path = join(srcDir, file)
    const source = readFileSync(path, 'utf8')
    for (const tag of linkTags(source)) {
      if (PRIMARY_INK.test(tag)) offenders.push(relative(srcDir, path))
    }
  }
  expect(offenders).toEqual([])
})
