import { zodResolver } from '@hookform/resolvers/zod'
import { act, fireEvent, render, screen } from '@testing-library/react'
import { describe, expect, test } from 'bun:test'
import { useForm } from 'react-hook-form'
import { z } from '@/lib/zod'
import { Form } from '@/components/ui/form'
import {
  ShareTermsFields,
  type ShareTermsValues,
  checkSharePeriod,
  defaultShareTermsValues,
  shareTermsShape,
} from './share-terms-form'

type Field = Exclude<keyof typeof shareTermsShape, 'models'>

const cases: [Field, string, boolean][] = [
  ['usdLimit', '', true],
  ['usdLimit', '0.000000001', true],
  ['usdLimit', '12.50', true],
  ['usdLimit', '999999999.999999999', true],
  ['usdLimit', '0', false],
  ['usdLimit', '0.000', false],
  ['usdLimit', '-5', false],
  ['usdLimit', '1000000000', false],
  ['usdLimit', '1.0000000001', false],
  ['usdLimit', '05', false],
  ['usdLimit', '1e3', false],
  ['requestLimit', '', true],
  ['requestLimit', '1', true],
  ['requestLimit', '1000000000', true],
  ['requestLimit', '0', false],
  ['requestLimit', '1000000001', false],
  ['requestLimit', '1.5', false],
  ['requestLimit', '-1', false],
  ['maxOutputTokens', '', true],
  ['maxOutputTokens', '1', true],
  ['maxOutputTokens', '1000000', true],
  ['maxOutputTokens', '0', false],
  ['maxOutputTokens', '1000001', false],
]

describe('share terms bounds', () => {
  test.each(cases)('%s %p valid: %p', (field, value, valid) => {
    expect(shareTermsShape[field].safeParse(value).success).toBe(valid)
  })

  const models = (count: number, length = 8) =>
    Array.from({ length: count }, (_, index) =>
      String(index).padStart(length, 'm')
    )

  test.each([
    [models(1), true],
    [models(100), true],
    [models(1, 128), true],
    [[], false],
    [models(101), false],
    [models(1, 129), false],
    [[''], false],
  ])('models %# valid: %p', (value, valid) => {
    expect(shareTermsShape.models.safeParse(value).success).toBe(valid)
  })
})

describe('share period dates', () => {
  const schema = z.object(shareTermsShape).superRefine(checkSharePeriod)
  const values = {
    ...defaultShareTermsValues(['m']),
    startsOn: '2099-02-01',
    endsOn: '2099-03-31',
  }
  const issuesFor = (patch: Partial<typeof values>) => {
    const result = schema.safeParse({ ...values, ...patch })
    return result.success
      ? []
      : result.error.issues.map(
          (issue) => `${issue.path.join('.')}: ${issue.message}`
        )
  }

  test('an impossible end date is a field error, not a rolled-over date', () => {
    expect(issuesFor({ endsOn: '2099-02-30' })).toEqual([
      'endsOn: End date is not a valid date.',
    ])
  })

  test('an impossible start date is a field error', () => {
    expect(issuesFor({ startsOn: '2099-13-01' })).toEqual([
      'startsOn: Start date is not a valid date.',
    ])
  })

  test('real dates, including a leap day, pass', () => {
    expect(issuesFor({ startsOn: '2096-02-29', endsOn: '2099-12-31' })).toEqual(
      []
    )
    expect(issuesFor({ startsOn: '' })).toEqual([])
  })
})

function ModelsHarness() {
  const form = useForm<ShareTermsValues>({
    resolver: zodResolver(z.object(shareTermsShape)),
    defaultValues: defaultShareTermsValues([]),
  })
  return (
    <Form {...form}>
      <form onSubmit={form.handleSubmit(() => {})}>
        <ShareTermsFields
          control={form.control}
          models={[{ id: 'claude-sonnet' }, { id: 'claude-haiku' }]}
        />
        <button type='submit'>Save</button>
      </form>
    </Form>
  )
}

describe('model checkboxes', () => {
  test('no model chosen: the error is on each checkbox and the first is focused', async () => {
    render(<ModelsHarness />)
    const save = screen.getByRole('button', { name: 'Save' })
    save.focus()

    await act(async () => {
      fireEvent.click(save)
    })

    const message = screen.getByText('Choose at least one model.')
    const checkboxes = screen.getAllByRole('checkbox')
    expect(checkboxes).toHaveLength(2)
    expect(document.activeElement === checkboxes[0]).toBe(true)
    for (const checkbox of checkboxes) {
      expect(checkbox.getAttribute('aria-invalid')).toBe('true')
      expect(checkbox.getAttribute('aria-describedby')?.split(' ')).toContain(
        message.id
      )
    }
    expect(
      screen.getByRole('group', { name: 'Models' }).hasAttribute('aria-invalid')
    ).toBe(false)
  })
})
