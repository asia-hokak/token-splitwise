import { render, screen } from '@testing-library/react'
import { describe, expect, test } from 'bun:test'
import { Input } from '@/components/ui/input'

describe('Input', () => {
  test('is a 32px bordered control with no resting shadow', () => {
    render(<Input aria-label='Name' />)

    const classes = screen.getByRole('textbox').className.split(' ')
    expect(classes).toContain('h-8')
    expect(classes).toContain('border')
    expect(classes.filter((c) => c.startsWith('shadow'))).toEqual([])
  })
})
