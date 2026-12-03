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

describe('without constructable stylesheets', () => {
  let owner: object | null = null
  let descriptor: PropertyDescriptor | undefined

  afterEach(() => {
    if (owner && descriptor) {
      Object.defineProperty(owner, 'adoptedStyleSheets', descriptor)
    }
    owner = null
  })

  test('add() and remove() do nothing instead of throwing', () => {
    for (let o = Document.prototype; o; o = Object.getPrototypeOf(o)) {
      descriptor = Object.getOwnPropertyDescriptor(o, 'adoptedStyleSheets')
      if (descriptor) {
        owner = o
        break
      }
    }
    if (!owner) throw new Error('adoptedStyleSheets not found on Document')
    Reflect.deleteProperty(owner, 'adoptedStyleSheets')
    expect('adoptedStyleSheets' in document).toBe(false)

    const styleTags = () => document.head.querySelectorAll('style').length
    const before = styleTags()
    const singleton = stylesheetSingleton()

    expect(() => {
      singleton.add(LOCK)
      singleton.add(LOCK)
      singleton.remove()
      singleton.remove()
      singleton.remove()
    }).not.toThrow()
    expect(styleTags()).toBe(before)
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
