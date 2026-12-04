import { render, screen } from '@testing-library/react'
import { describe, expect, test } from 'bun:test'
import { NativeSelect } from '@/components/ui/native-select'

describe('NativeSelect', () => {
  test('forwards props to the select and hides the chevron from assistive tech', () => {
    render(
      <NativeSelect aria-label='Group' className='sm:w-64' defaultValue='b'>
        <option value='a'>A</option>
        <option value='b'>B</option>
      </NativeSelect>
    )

    const select = screen.getByRole('combobox', { name: 'Group' })
    expect((select as HTMLSelectElement).value).toBe('b')
    expect(select.parentElement?.className).toContain('sm:w-64')
    expect(
      select.parentElement?.querySelector('svg')?.getAttribute('aria-hidden')
    ).toBe('true')
  })

  test('is a 32px control with no resting shadow', () => {
    render(<NativeSelect aria-label='Group' />)

    const classes = screen.getByRole('combobox').className.split(' ')
    expect(classes).toContain('h-8')
    expect(classes.filter((c) => c.startsWith('shadow'))).toEqual([])
  })
})
