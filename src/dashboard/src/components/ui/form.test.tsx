import { zodResolver } from '@hookform/resolvers/zod'
import { act, fireEvent, render, screen } from '@testing-library/react'
import { describe, expect, test } from 'bun:test'
import { useForm } from 'react-hook-form'
import { z } from '@/lib/zod'
import { Button } from '@/components/ui/button'
import {
  Form,
  FormControl,
  FormDescription,
  FormField,
  FormItem,
  FormLabel,
  FormMessage,
} from '@/components/ui/form'
import { Input } from '@/components/ui/input'

const formSchema = z.object({
  handle: z.string().min(1, 'Handle is required.'),
})
type HandleForm = z.infer<typeof formSchema>

function HandleFormHarness({
  onSubmit,
}: {
  onSubmit: (values: HandleForm) => Promise<void>
}) {
  const form = useForm<HandleForm>({
    resolver: zodResolver(formSchema),
    defaultValues: { handle: '' },
  })

  return (
    <Form {...form}>
      <form onSubmit={form.handleSubmit(onSubmit)}>
        <FormField
          control={form.control}
          name='handle'
          render={({ field }) => (
            <FormItem>
              <FormLabel>Handle</FormLabel>
              <FormControl>
                <Input autoComplete='off' {...field} />
              </FormControl>
              <FormDescription>Your public name.</FormDescription>
              <FormMessage />
            </FormItem>
          )}
        />
        <Button type='submit' disabled={form.formState.isSubmitting}>
          Save
        </Button>
      </form>
    </Form>
  )
}

describe('Form field pattern', () => {
  test('labels the input and links the description', () => {
    render(<HandleFormHarness onSubmit={async () => {}} />)
    const input = screen.getByLabelText('Handle')
    expect(input.getAttribute('aria-invalid')).toBe('false')
    const describedBy = input.getAttribute('aria-describedby') ?? ''
    expect(document.getElementById(describedBy)?.textContent).toBe(
      'Your public name.'
    )
  })

  test('associates a zod error message with the invalid input', async () => {
    render(<HandleFormHarness onSubmit={async () => {}} />)

    await act(async () => {
      fireEvent.click(screen.getByRole('button', { name: 'Save' }))
    })

    const input = screen.getByLabelText('Handle')
    expect(input.getAttribute('aria-invalid')).toBe('true')
    const ids = (input.getAttribute('aria-describedby') ?? '').split(' ')
    const messages = ids.map((id) => document.getElementById(id)?.textContent)
    expect(messages).toContain('Handle is required.')
  })

  test('disables submit while submitting', async () => {
    let finish!: () => void
    const submitted: HandleForm[] = []
    const onSubmit = (values: HandleForm) => {
      submitted.push(values)
      return new Promise<void>((resolve) => {
        finish = resolve
      })
    }
    render(<HandleFormHarness onSubmit={onSubmit} />)

    fireEvent.change(screen.getByLabelText('Handle'), {
      target: { value: 'ana' },
    })
    const save = screen.getByRole('button', { name: 'Save' })
    await act(async () => {
      fireEvent.click(save)
    })
    expect(submitted).toEqual([{ handle: 'ana' }])
    expect(save.hasAttribute('disabled')).toBe(true)

    await act(async () => finish())
    expect(save.hasAttribute('disabled')).toBe(false)
  })
})
