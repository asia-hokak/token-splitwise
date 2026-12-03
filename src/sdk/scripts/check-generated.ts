// Fails when src/generated/schema.ts no longer matches contracts/openapi.yaml.
// Regenerates into a throwaway temp dir with the same CLI `bun run generate` uses.
import { mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'

const packageDir = resolve(import.meta.dir, '..')
const committed = join(packageDir, 'src/generated/schema.ts')
const scratch = mkdtempSync(join(tmpdir(), 'sdk-schema-'))
const fresh = join(scratch, 'schema.ts')

try {
  const generate = Bun.spawnSync(
    [
      'bunx',
      '--no-install',
      'openapi-typescript',
      '../../contracts/openapi.yaml',
      '-o',
      fresh,
    ],
    { cwd: packageDir, stdout: 'inherit', stderr: 'inherit' }
  )
  if (generate.exitCode !== 0) {
    console.error('check:generated: openapi-typescript failed')
    process.exitCode = 1
  } else if (readFileSync(fresh, 'utf8') !== readFileSync(committed, 'utf8')) {
    console.error(
      'check:generated: src/generated/schema.ts is stale. Run `bun run generate` and commit it.'
    )
    process.exitCode = 1
  } else {
    console.log('check:generated: src/generated/schema.ts matches the contract')
  }
} finally {
  rmSync(scratch, { recursive: true, force: true })
}
