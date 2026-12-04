import { expect, test } from 'bun:test'
import { createHash } from 'node:crypto'
import { readFileSync, readdirSync } from 'node:fs'
import { join, relative } from 'node:path'

const vendor = join(import.meta.dir, '../vendor')
const listed = new Map(
  [
    ...readFileSync(join(vendor, 'VENDORED.md'), 'utf8').matchAll(
      /^\| `([^`]+)` \| `[^`]+` \| `([0-9a-f]{64})` \|$/gm
    ),
  ].map(([, file = '', sha = '']) => [file, sha])
)

function files(dir: string): string[] {
  return readdirSync(dir, { withFileTypes: true }).flatMap((entry) =>
    entry.isDirectory()
      ? files(join(dir, entry.name))
      : [relative(vendor, join(dir, entry.name))]
  )
}

test('VENDORED.md lists every vendored file and nothing else', () => {
  const present = files(vendor)
    .filter((file) => file !== 'VENDORED.md')
    .sort()
  expect(present).toEqual([...listed.keys()].sort())
})

test('every vendored file is byte-identical to the upstream file', () => {
  const changed = [...listed].filter(
    ([file, sha]) =>
      createHash('sha256')
        .update(readFileSync(join(vendor, file)))
        .digest('hex') !== sha
  )
  expect(changed.map(([file]) => file)).toEqual([])
})
