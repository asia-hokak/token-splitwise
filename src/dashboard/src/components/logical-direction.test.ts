import { Glob } from 'bun'
import { describe, expect, test } from 'bun:test'
import ts from 'typescript'

const PHYSICAL =
  /^-?(?:m[lr]|p[lr]|left|right|scroll-[mp][lr]|border-[lr]|rounded-[lr]|rounded-[tb][lr])-|^(?:border-[lr]|rounded-[lr]|rounded-[tb][lr])$|^text-(?:left|right)$|^slide-(?:in-from|out-to)-(?:left|right)(?:-|$)/

const ALLOWED = new Set([
  // Radix's data-side is physical; these slides are correct in RTL too.
  'ui/tooltip.tsx: data-[side=left]:slide-in-from-right-2',
  'ui/tooltip.tsx: data-[side=right]:slide-in-from-left-2',
  'ui/popover.tsx: data-[side=left]:slide-in-from-right-2',
  'ui/popover.tsx: data-[side=right]:slide-in-from-left-2',
  // Centring with -translate-x-1/2 is symmetric, so correct in RTL too.
  'ui/alert-dialog.tsx: left-1/2',
])

function utilityOf(className: string) {
  let depth = 0
  let start = 0
  for (let i = 0; i < className.length; i++) {
    const char = className[i]
    if (char === '[') depth++
    else if (char === ']') depth--
    else if (char === ':' && depth === 0) start = i + 1
  }
  return className.slice(start).replace(/^!|!$/g, '')
}

function physicalClasses(text: string) {
  return text.split(/\s+/).filter((name) => PHYSICAL.test(utilityOf(name)))
}

function stringLiterals(fileName: string, source: string) {
  const file = ts.createSourceFile(fileName, source, ts.ScriptTarget.Latest)
  const found: string[] = []
  const visit = (node: ts.Node) => {
    if (ts.isStringLiteralLike(node)) found.push(node.text)
    node.forEachChild(visit)
  }
  visit(file)
  return found
}

const componentsDir = new URL('.', import.meta.url).pathname

describe('logical direction utilities', () => {
  test('the detector flags physical classes and passes logical ones', () => {
    expect(
      physicalClasses(
        'ml-2 md:pl-4 -right-2 text-left border-r group-data-[side=left]:border-l rounded-tl-md data-[state=open]:slide-in-from-left [[data-x]_&]:left-0'
      )
    ).toHaveLength(9)
    expect(
      physicalClasses(
        'ms-2 pe-8 -end-2 start-0 text-start border-s rounded-lg place-items-center group-data-[side=left]:rotate-180 slide-in-from-start transition-[left,right,width]'
      )
    ).toEqual([])
  })

  test('no component under src/components uses a physical class', async () => {
    const offenders: string[] = []
    for await (const path of new Glob('**/*.tsx').scan(componentsDir)) {
      if (path.endsWith('.test.tsx')) continue
      const source = await Bun.file(componentsDir + path).text()
      for (const literal of stringLiterals(path, source)) {
        for (const name of physicalClasses(literal)) {
          const offender = `${path}: ${name}`
          if (!ALLOWED.has(offender)) offenders.push(offender)
        }
      }
    }
    expect(offenders).toEqual([])
  })
})
