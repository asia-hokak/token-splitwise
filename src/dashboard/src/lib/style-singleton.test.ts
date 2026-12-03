import { afterEach, describe, expect, test } from 'bun:test'
import { dirname } from 'node:path'
import { styleSingletonThroughCssom } from '../../vite.config'
import { stylesheetSingleton } from './style-singleton'

const LOCK = 'body[data-scroll-locked] { overflow: hidden !important; }'
const sheetText = (sheet: CSSStyleSheet | undefined) =>
  [...(sheet?.cssRules ?? [])].map((rule) => rule.cssText).join(' ')

afterEach(() => {
  document.adoptedStyleSheets = []
  document.body.removeAttribute('data-scroll-locked')
})

describe('stylesheetSingleton', () => {
  test('adopts one sheet per singleton, ref-counted, and never appends a <style>', () => {
    const styleTags = () => document.head.querySelectorAll('style').length
    const before = styleTags()
    const singleton = stylesheetSingleton()

    singleton.add(LOCK)
    expect(document.adoptedStyleSheets.length).toBe(1)
    expect(sheetText(document.adoptedStyleSheets[0])).toContain(
      'body[data-scroll-locked]'
    )
    document.body.setAttribute('data-scroll-locked', '1')
    expect(getComputedStyle(document.body).overflow).toBe('hidden')

    singleton.add(LOCK)
    expect(document.adoptedStyleSheets.length).toBe(1)

    singleton.remove()
    expect(document.adoptedStyleSheets.length).toBe(1)
    singleton.remove()
    expect(document.adoptedStyleSheets.length).toBe(0)
    expect(getComputedStyle(document.body).overflow).not.toBe('hidden')
    expect(styleTags()).toBe(before)
  })

  test('leaves sheets adopted by others in place', () => {
    const other = new CSSStyleSheet()
    document.adoptedStyleSheets = [other]
    const singleton = stylesheetSingleton()

    singleton.add(LOCK)
    singleton.remove()

    expect(document.adoptedStyleSheets.length).toBe(1)
    expect(document.adoptedStyleSheets[0] === other).toBe(true)
  })
})

// A transitive dependency: Radix Dialog → react-remove-scroll → it.
function resolveSingleton(build: 'es5' | 'es2015') {
  let dir = import.meta.dir
  for (const pkg of [
    'radix-ui',
    '@radix-ui/react-dialog',
    'react-remove-scroll',
    'react-style-singleton',
  ]) {
    dir = dirname(Bun.resolveSync(pkg, dir))
  }
  return `${dirname(dir)}/${build}/singleton.js`
}

describe('the build', () => {
  const transform = styleSingletonThroughCssom().transform as (
    code: string,
    id: string
  ) => string | undefined

  test('routes react-style-singleton through the CSSOM singleton', async () => {
    const id = resolveSingleton('es2015')
    const built = transform(await Bun.file(id).text(), id)

    expect(built).toBe(
      `export { stylesheetSingleton } from ${JSON.stringify(Bun.resolveSync('./style-singleton.ts', import.meta.dir))}`
    )
  })

  test('stops when the CommonJS build or an unknown version is bundled', async () => {
    expect(() => transform('', resolveSingleton('es5'))).toThrow(/CommonJS/)
    const es2015 = resolveSingleton('es2015')
    expect(() => transform('export const x = 1', es2015)).toThrow(
      /makeStyleTag/
    )
  })
})
