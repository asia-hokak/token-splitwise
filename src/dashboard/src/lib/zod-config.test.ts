import { expect, spyOn, test } from 'bun:test'
import { z } from 'zod'
import './zod-config'

test('building and parsing an object schema never compiles code', () => {
  const compile = spyOn(globalThis, 'Function')
  try {
    z.object({ name: z.string() }).parse({ name: 'ok' })
    expect(compile).not.toHaveBeenCalled()
  } finally {
    compile.mockRestore()
  }
})
