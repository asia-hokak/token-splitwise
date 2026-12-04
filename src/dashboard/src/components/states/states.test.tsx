import { fireEvent, render, screen } from '@testing-library/react'
import { describe, expect, mock, test } from 'bun:test'
import { Inbox } from 'lucide-react'
import { Button } from '@/components/ui/button'
import { EmptyState } from './empty-state'
import { ErrorState } from './error-state'
import { LoadingState } from './loading-state'

describe('LoadingState', () => {
  test('announces one polite status with readable text and skeleton rows', () => {
    const { container } = render(
      <LoadingState label='Loading loans…' rows={3} />
    )
    const status = screen.getByRole('status')
    // aria-busy would tell a screen reader to hold the label back.
    expect(status.hasAttribute('aria-busy')).toBe(false)
    expect(status.textContent).toBe('Loading loans…')
    const rows = container.querySelectorAll('[aria-hidden] > div')
    expect(rows.length).toBe(3)
    expect(rows[0]?.className).toContain('min-h-10')
    expect(rows[0]?.querySelectorAll('[data-slot="skeleton"]').length).toBe(2)
  })

  test('the table layout draws bordered ledger rows', () => {
    const { container } = render(
      <LoadingState label='Loading expenses…' rows={2} layout='table' />
    )
    const table = container.querySelector('[aria-hidden]')
    expect(table?.className).toContain('border')
    expect(table?.children.length).toBe(2)
    expect(table?.children[0]?.className).toContain('h-10')
  })
})

describe('EmptyState', () => {
  test('says what is empty and renders the primary action', () => {
    render(
      <EmptyState
        title='No loans yet'
        description='Lend credit to a friend to see it here.'
        action={<Button>Lend credit</Button>}
      />
    )
    screen.getByText('No loans yet')
    screen.getByText('Lend credit to a friend to see it here.')
    screen.getByRole('button', { name: 'Lend credit' })
  })

  test('renders no action slot when none is given', () => {
    render(<EmptyState title='Nothing here' />)
    expect(screen.queryByRole('button') === null).toBe(true)
  })

  test('hides its icon from assistive technology', () => {
    const { container } = render(<EmptyState icon={Inbox} title='No mail' />)
    expect(container.querySelector('svg')?.getAttribute('aria-hidden')).toBe(
      'true'
    )
  })
})

describe('ErrorState', () => {
  test('is an alert naming what failed, and Retry calls onRetry', () => {
    const onRetry = mock(() => {})
    render(<ErrorState title="Couldn't load loans." onRetry={onRetry} />)

    expect(screen.getByRole('alert').textContent).toContain(
      "Couldn't load loans."
    )
    fireEvent.click(screen.getByRole('button', { name: 'Try again' }))
    expect(onRetry).toHaveBeenCalledTimes(1)
  })

  test('offers no Retry when there is nothing to retry', () => {
    render(<ErrorState title='This group no longer exists.' />)
    expect(screen.queryByRole('button') === null).toBe(true)
  })

  test('while retrying, Retry keeps focus and ignores another press', () => {
    const onRetry = mock(() => {})
    render(
      <ErrorState title="Couldn't load loans." onRetry={onRetry} retrying />
    )
    const retry = screen.getByRole('button', { name: 'Try again' })
    retry.focus()
    fireEvent.click(retry)

    expect(retry.getAttribute('aria-disabled')).toBe('true')
    expect(document.activeElement === retry).toBe(true)
    expect(onRetry).toHaveBeenCalledTimes(0)
  })
})
