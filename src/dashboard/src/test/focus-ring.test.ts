import { expect, test } from 'bun:test'
import { readFileSync } from 'node:fs'
import { join } from 'node:path'

const src = join(import.meta.dir, '..')

// A ring in a border colour drops below 3:1 on several themes; the focus
// colour is the one the vendored global ring uses.
test('every focus ring we colour ourselves uses the focus colour', () => {
  const offenders = [...new Bun.Glob('**/*.tsx').scanSync(src)]
    .filter((file) => !file.startsWith('vendor/'))
    .flatMap((file) =>
      (readFileSync(join(src, file), 'utf8').match(/[^\s'"`]+/g) ?? [])
        .filter(
          (token) => token.includes('focus') && token.includes(':outline-v2-')
        )
        .filter((token) => !/:outline-v2-border-border-focus!?$/.test(token))
        .map((token) => `${file}: ${token}`)
    )
  expect(offenders).toEqual([])
})
