import { describe, expect, test } from 'bun:test'
import { readdirSync } from 'node:fs'
import { join, relative } from 'node:path'

// routeTree.gen imports every route file into the entry chunk. The router
// plugin's autoCodeSplitting moves only these options, and the imports only
// they use, into lazy chunks; validateSearch, beforeLoad and anything else
// stay eager. A feature imported for any other use drags its forms, zod and
// react-hook-form into the entry.
const SPLIT_KEYS = ['component', 'errorComponent', 'notFoundComponent']

// Eager on purpose: pendingComponent is not split by default, and this module
// is a few lines of layout.
const ALLOWED = new Set(['_authenticated/route.tsx: SessionPending'])

const routesDir = join(import.meta.dir, 'routes')

function routeFiles() {
  return readdirSync(routesDir, { recursive: true, encoding: 'utf8' })
    .filter((file) => file.endsWith('.tsx') || file.endsWith('.ts'))
    .map((file) => join(routesDir, file))
}

type Finding = { feature: number; eager: string[] }

export function eagerFeatureImports(file: string, source: string): Finding {
  const eager: string[] = []
  const all = source.match(/from '@\/features\//g)?.length ?? 0
  const named = [
    ...source.matchAll(
      /import (type )?\{([^}]*)\} from '(@\/features\/[^']+)'/g
    ),
  ]
  if (named.length !== all) eager.push(`${file}: non-named feature import`)
  for (const [statement, typeOnly, names = '', path = ''] of named) {
    if (typeOnly || /^@\/features\/[^/]+\/search$/.test(path)) continue
    const rest = source.replace(statement, '')
    for (const raw of names.split(',')) {
      const name = raw.trim()
      if (!name || name.startsWith('type ')) continue
      const uses = rest.match(new RegExp(`\\b${name}\\b`, 'g'))?.length ?? 0
      const split =
        rest.match(
          new RegExp(`\\b(?:${SPLIT_KEYS.join('|')}): ${name}\\b`, 'g')
        )?.length ?? 0
      const key = `${file}: ${name}`
      if (uses !== split && !ALLOWED.has(key)) eager.push(key)
    }
  }
  return { feature: named.length, eager }
}

describe('route files keep features out of the entry chunk', () => {
  test('features are imported only as split route components', async () => {
    let feature = 0
    const eager: string[] = []
    for (const path of routeFiles()) {
      const found = eagerFeatureImports(
        relative(routesDir, path),
        await Bun.file(path).text()
      )
      feature += found.feature
      eager.push(...found.eager)
    }
    expect(eager).toEqual([])
    // Not vacuous: the routes do import their pages from features.
    expect(feature).toBeGreaterThan(5)
  })

  test('flags a feature import used outside a split option', () => {
    const source = `import { Settings, validate } from '@/features/settings'
export const Route = createFileRoute('/x')({ validateSearch: validate, component: Settings })`
    expect(eagerFeatureImports('x.tsx', source).eager).toEqual([
      'x.tsx: validate',
    ])
  })

  test('allows a search module and split components', () => {
    const source = `import { validate } from '@/features/settings/search'
import { Settings } from '@/features/settings'
export const Route = createFileRoute('/x')({ validateSearch: validate, component: Settings })`
    expect(eagerFeatureImports('x.tsx', source).eager).toEqual([])
  })
})
