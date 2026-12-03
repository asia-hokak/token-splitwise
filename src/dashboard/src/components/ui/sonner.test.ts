import { expect, test } from 'bun:test'
import { sonnerWithoutStyleInjection } from '../../../vite.config'

test('the build stops sonner injecting a <style> that the CSP blocks', async () => {
  const id = Bun.resolveSync('sonner', import.meta.dir)
  const transform = sonnerWithoutStyleInjection().transform as (
    code: string,
    id: string
  ) => string
  const built = transform(await Bun.file(id).text(), id)
  const insertCSS = built.match(/function __insertCSS\(code\) \{[\s\S]*?\n\}/)
  if (!insertCSS) throw new Error('__insertCSS not found in sonner')

  const styleCount = () => document.head.querySelectorAll('style').length
  const before = styleCount()

  new Function(`${insertCSS[0]}\n__insertCSS('[data-sonner-toaster]{}')`)()

  expect(styleCount()).toBe(before)
})
