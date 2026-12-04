import { expect, test } from 'bun:test'
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { STYLE_INJECT, solidSonnerWithoutStyleInjection } from './solid-sonner'

const dist = join(import.meta.dir, '../node_modules/solid-sonner/dist')
// The hook uses no plugin context.
const transform = solidSonnerWithoutStyleInjection().transform as (
  code: string,
  id: string
) => string | undefined

test.each(['index.jsx', 'dev.jsx', 'index.js', 'dev.js'])(
  'turns off the <style> injection in solid-sonner/dist/%s',
  (file) => {
    const id = join(dist, file)
    const out = transform(readFileSync(id, 'utf8'), id)
    expect(
      typeof out === 'string' && out.includes(`${STYLE_INJECT} return;`)
    ).toBe(true)
  }
)

test('throws when solid-sonner no longer has the code it patches', () => {
  expect(() => transform('export {}', join(dist, 'index.jsx'))).toThrow(
    'solid-sonner no longer defines styleInject'
  )
})

test('leaves other modules alone', () => {
  expect(
    transform('export {}', '/x/node_modules/sonner/dist/index.mjs')
  ).toBeUndefined()
})
