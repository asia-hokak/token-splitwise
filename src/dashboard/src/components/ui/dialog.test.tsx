import { act, fireEvent, render, screen } from '@testing-library/react'
import { describe, expect, mock, test } from 'bun:test'
import {
  AlertDialog,
  AlertDialogContent,
  AlertDialogDescription,
  AlertDialogFooter,
  AlertDialogHeader,
  AlertDialogTitle,
} from '@/components/ui/alert-dialog'
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from '@/components/ui/dialog'

function classesOf(selector: string) {
  return document.querySelector(selector)?.className.split(' ') ?? []
}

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

  test('is 480px wide by default and 680px at the large size', () => {
    const { rerender } = render(
      <Dialog open>
        <DialogContent>
          <DialogTitle>Settle up</DialogTitle>
          <DialogDescription>Record a payment.</DialogDescription>
        </DialogContent>
      </Dialog>
    )
    expect(classesOf('[role=dialog]')).toContain('max-w-[480px]')

    rerender(
      <Dialog open>
        <DialogContent size='lg'>
          <DialogTitle>Settle up</DialogTitle>
          <DialogDescription>Record a payment.</DialogDescription>
        </DialogContent>
      </Dialog>
    )
    expect(classesOf('[role=dialog]')).toContain('max-w-[680px]')
    expect(classesOf('[role=dialog]')).not.toContain('max-w-[480px]')
  })

  test('scrolls its body under a sticky header and footer, keeping the close button outside', () => {
    render(
      <Dialog open>
        <DialogContent>
          <DialogHeader>
            <DialogTitle>Settle up</DialogTitle>
            <DialogDescription>Record a payment.</DialogDescription>
          </DialogHeader>
          <DialogFooter>
            <button type='button'>Save</button>
          </DialogFooter>
        </DialogContent>
      </Dialog>
    )
    const header = document.querySelector('[data-slot=dialog-header]')
    const body = header?.parentElement
    expect(body?.className.split(' ')).toContain('overflow-y-auto')
    expect(body?.parentElement?.getAttribute('role')).toBe('dialog')
    expect(classesOf('[data-slot=dialog-header]')).toContain('sticky')
    expect(classesOf('[data-slot=dialog-footer]')).toContain('sticky')
    expect(
      body?.contains(screen.getByRole('button', { name: 'Close' })) ?? true
    ).toBe(false)
  })

  test('passes bodyClassName to the scrolling body', () => {
    render(
      <Dialog open>
        <DialogContent bodyClassName='gap-0 p-0'>
          <DialogTitle>Command palette</DialogTitle>
        </DialogContent>
      </Dialog>
    )
    const body = document
      .querySelector('[data-slot=dialog-title]')
      ?.parentElement?.className.split(' ')
    expect(body).toContain('p-0')
    expect(body).toContain('gap-0')
    expect(body).not.toContain('p-4')
  })

  test('renders no inline styles, which the CSP would block', () => {
    render(
      <Dialog open>
        <DialogContent>
          <DialogHeader>
            <DialogTitle>Settle up</DialogTitle>
            <DialogDescription>Record a payment.</DialogDescription>
          </DialogHeader>
        </DialogContent>
      </Dialog>
    )
    const styled = document
      .querySelector('[role=dialog]')
      ?.querySelectorAll('[style]').length
    expect(styled).toBe(0)
  })
})

describe('AlertDialogContent', () => {
  test('shares the dialog width, body scroll and sticky footer', () => {
    render(
      <AlertDialog open>
        <AlertDialogContent>
          <AlertDialogHeader>
            <AlertDialogTitle>Revoke key?</AlertDialogTitle>
            <AlertDialogDescription>It stops working.</AlertDialogDescription>
          </AlertDialogHeader>
          <AlertDialogFooter>
            <button type='button'>Revoke</button>
          </AlertDialogFooter>
        </AlertDialogContent>
      </AlertDialog>
    )
    screen.getByRole('alertdialog', { name: 'Revoke key?' })
    expect(classesOf('[role=alertdialog]')).toContain('max-w-[480px]')
    expect(classesOf('[data-slot=alert-dialog-footer]')).toContain('sticky')
    expect(
      document
        .querySelector('[data-slot=alert-dialog-footer]')
        ?.parentElement?.className.split(' ')
    ).toContain('overflow-y-auto')
  })
})
