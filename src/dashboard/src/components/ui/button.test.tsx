import { describe, expect, test } from 'bun:test'
import { buttonVariants } from '@/components/ui/button'

const variants = ['default', 'destructive', 'outline', 'ghost', 'link'] as const

describe('buttonVariants', () => {
  test('defaults to a 32px control', () => {
    expect(buttonVariants().split(' ')).toContain('h-8')
  })

  test('no variant carries a resting shadow', () => {
    for (const variant of variants) {
      const resting = buttonVariants({ variant })
        .split(' ')
        .filter((c) => !c.includes(':'))
      expect(resting.filter((c) => c.startsWith('shadow'))).toEqual([])
    }
  })

  test('icon sizes stay square', () => {
    expect(buttonVariants({ size: 'icon' }).split(' ')).toContain('size-8')
    expect(buttonVariants({ size: 'icon-sm' }).split(' ')).toContain('size-7')
  })
})
