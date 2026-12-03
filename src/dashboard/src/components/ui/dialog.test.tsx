import { act, fireEvent, render, screen } from '@testing-library/react'
import { describe, expect, mock, test } from 'bun:test'
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogTitle,
} from '@/components/ui/dialog'

describe('DialogContent', () => {
  test('has a named close button that closes the dialog', async () => {
    const onOpenChange = mock()
    render(
      <Dialog open onOpenChange={onOpenChange}>
        <DialogContent>
          <DialogTitle>Settle up</DialogTitle>
          <DialogDescription>Record a payment.</DialogDescription>
        </DialogContent>
      </Dialog>
    )

    screen.getByRole('dialog', { name: 'Settle up' })
    await act(async () => {
      fireEvent.click(screen.getByRole('button', { name: 'Close' }))
    })
    expect(onOpenChange).toHaveBeenCalledWith(false)
  })

  test('Tab and Shift+Tab wrap inside the dialog', () => {
    render(
      <>
        <button type='button'>Outside</button>
        <Dialog open>
          <DialogContent>
            <DialogTitle>Settle up</DialogTitle>
            <DialogDescription>Record a payment.</DialogDescription>
            <input aria-label='Amount' />
          </DialogContent>
        </Dialog>
      </>
    )
    const first = screen.getByLabelText('Amount')
    const last = screen.getByRole('button', { name: 'Close' })
    expect(document.activeElement === first).toBe(true)

    fireEvent.keyDown(first, { key: 'Tab', shiftKey: true })
    expect(document.activeElement === last).toBe(true)
    fireEvent.keyDown(last, { key: 'Tab' })
    expect(document.activeElement === first).toBe(true)
  })
})
