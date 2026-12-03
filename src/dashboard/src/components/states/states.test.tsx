import { fireEvent, render, screen } from '@testing-library/react'
import { describe, expect, mock, test } from 'bun:test'
import { Button } from '@/components/ui/button'
import { EmptyState } from './empty-state'
import { ErrorState } from './error-state'
import { LoadingState } from './loading-state'

describe('LoadingState', () => {
  test('announces a busy status with readable text and skeleton rows', () => {
    const { container } = render(
      <LoadingState label='Loading loans…' rows={3} />
    )
    const status = screen.getByRole('status')
    expect(status.getAttribute('aria-busy')).toBe('true')
    expect(status.textContent).toBe('Loading loans…')
    expect(container.querySelectorAll('[data-slot="skeleton"]').length).toBe(3)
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
    expect(screen.getByText('No loans yet')).toBeDefined()
    expect(
      screen.getByText('Lend credit to a friend to see it here.')
    ).toBeDefined()
    expect(screen.getByRole('button', { name: 'Lend credit' })).toBeDefined()
  })

  test('renders no action slot when none is given', () => {
    render(<EmptyState title='Nothing here' />)
    expect(screen.queryByRole('button')).toBeNull()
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
})
