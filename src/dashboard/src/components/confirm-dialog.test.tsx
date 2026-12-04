import { useState } from 'react'
import { act, fireEvent, render, screen, waitFor } from '@testing-library/react'
import { ApiError } from '@token-splitwise/sdk'
import { describe, expect, mock, test } from 'bun:test'
import { ConfirmDialog } from './confirm-dialog'

function deferred() {
  let resolve!: () => void
  let reject!: (reason: unknown) => void
  const promise = new Promise<void>((res, rej) => {
    resolve = res
    reject = rej
  })
  return { promise, resolve, reject }
}

function Harness({
  onConfirm,
  destructive,
}: {
  onConfirm: () => void | Promise<void>
  destructive?: boolean
}) {
  const [open, setOpen] = useState(true)
  return (
    <>
      <p data-testid='open-state'>{open ? 'open' : 'closed'}</p>
      <ConfirmDialog
        open={open}
        onOpenChange={setOpen}
        title='Revoke share?'
        description='This revokes the share "Team GPU pool" for @ana.'
        confirmLabel='Revoke'
        destructive={destructive}
        onConfirm={onConfirm}
      />
    </>
  )
}

const openState = () => screen.getByTestId('open-state').textContent

describe('ConfirmDialog', () => {
  test('is a labelled alertdialog that names the object', () => {
    render(<Harness onConfirm={() => {}} />)
    const dialog = screen.getByRole('alertdialog', { name: 'Revoke share?' })
    expect(dialog.textContent).toContain('"Team GPU pool" for @ana')
  })

  test('moves focus into the dialog, onto Cancel', () => {
    render(<Harness onConfirm={() => {}} />)
    expect(
      document.activeElement === screen.getByRole('button', { name: 'Cancel' })
    ).toBe(true)
  })

  test('Cancel closes without confirming', () => {
    const onConfirm = mock(() => {})
    render(<Harness onConfirm={onConfirm} />)
    fireEvent.click(screen.getByRole('button', { name: 'Cancel' }))
    expect(onConfirm).not.toHaveBeenCalled()
    expect(openState()).toBe('closed')
  })

  test('destructive variant styles the confirm button', () => {
    render(<Harness onConfirm={() => {}} destructive />)
    expect(screen.getByRole('button', { name: 'Revoke' }).className).toContain(
      'bg-destructive'
    )
  })

  test('disables both buttons while an async confirm runs, then closes', async () => {
    const pending = deferred()
    const onConfirm = mock(() => pending.promise)
    render(<Harness onConfirm={onConfirm} />)

    const confirm = screen.getByRole('button', { name: 'Revoke' })
    fireEvent.click(confirm)
    expect(confirm.hasAttribute('disabled')).toBe(true)
    expect(confirm.getAttribute('aria-busy')).toBe('true')
    expect(
      screen.getByRole('button', { name: 'Cancel' }).hasAttribute('disabled')
    ).toBe(true)
    expect(openState()).toBe('open')

    fireEvent.click(confirm)
    expect(onConfirm).toHaveBeenCalledTimes(1)

    await act(async () => pending.resolve())
    expect(openState()).toBe('closed')
  })

  test('stays open and shows the error when the confirm rejects', async () => {
    const pending = deferred()
    render(<Harness onConfirm={() => pending.promise} />)

    fireEvent.click(screen.getByRole('button', { name: 'Revoke' }))
    await act(async () => pending.reject(new Error('Share already revoked.')))

    expect(openState()).toBe('open')
    expect(screen.getByRole('alert').textContent).toBe('Share already revoked.')
    expect(
      screen.getByRole('button', { name: 'Revoke' }).hasAttribute('disabled')
    ).toBe(false)
  })

  test('words an API failure for people, not with the raw server text', async () => {
    const pending = deferred()
    render(<Harness onConfirm={() => pending.promise} />)

    fireEvent.click(screen.getByRole('button', { name: 'Revoke' }))
    await act(async () =>
      pending.reject(new ApiError(500, 'internal', 'internal server error'))
    )

    expect(screen.getByRole('alert').textContent).toBe(
      'The server hit a problem. Try again in a moment.'
    )
  })
})

test('closing returns focus to the button that opened it', async () => {
  function Opener() {
    const [open, setOpen] = useState(false)
    return (
      <>
        <button type='button' onClick={() => setOpen(true)}>
          Revoke
        </button>
        <ConfirmDialog
          open={open}
          onOpenChange={setOpen}
          title='Revoke share?'
          description='This revokes the share.'
          confirmLabel='Revoke'
          onConfirm={() => {}}
        />
      </>
    )
  }
  render(<Opener />)
  const trigger = screen.getByRole('button', { name: 'Revoke' })
  trigger.focus()
  fireEvent.click(trigger)
  expect(
    document.activeElement === screen.getByRole('button', { name: 'Cancel' })
  ).toBe(true)

  fireEvent.click(screen.getByRole('button', { name: 'Cancel' }))
  await waitFor(() => expect(document.activeElement === trigger).toBe(true))
})
