import {
  RouterProvider,
  createMemoryHistory,
  createRootRoute,
  createRouter,
} from '@tanstack/react-router'
import { act, fireEvent, render, screen, waitFor } from '@testing-library/react'
import { expect, test } from 'bun:test'
import { toast } from 'sonner'
import { RootLayout } from './root-layout'

// Sign-in never toasts, so the toaster loads after first paint instead of
// riding in the entry chunk.
test('the root layout does not import sonner up front', async () => {
  const source = await Bun.file(`${import.meta.dir}/root-layout.tsx`).text()
  const staticImport = /(from |^import )'(@\/components\/ui\/sonner|sonner)'/m
  expect(staticImport.test(source)).toBe(false)
})

function renderRootLayout() {
  const router = createRouter({
    routeTree: createRootRoute({
      component: RootLayout,
      notFoundComponent: () => null,
    }),
    history: createMemoryHistory({ initialEntries: ['/'] }),
  })
  render(<RouterProvider router={router} />)
}

test('a toast raised before the toaster loads shows at the top centre', async () => {
  renderRootLayout()
  toast('Session expired')

  const shown = await screen.findByText('Session expired')
  const toaster = shown.closest('[data-sonner-toaster]')
  expect(toaster?.getAttribute('data-y-position')).toBe('top')
  expect(toaster?.getAttribute('data-x-position')).toBe('center')
})

test('toasts are 320px wide in the app font, inset on phones, and close from a named button', async () => {
  renderRootLayout()
  toast('Key revoked')

  const shown = await screen.findByText('Key revoked')
  const toaster = shown.closest<HTMLElement>('[data-sonner-toaster]')
  expect(toaster?.classList.contains('!font-sans')).toBe(true)
  const style = toaster?.style
  expect(style?.getPropertyValue('--width')).toBe('320px')
  expect(style?.getPropertyValue('--mobile-offset-left')).toBe(
    'max(16px, calc(50% - 160px))'
  )
  expect(style?.getPropertyValue('--mobile-offset-right')).toBe(
    'max(16px, calc(50% - 160px))'
  )

  await act(async () => {
    fireEvent.click(screen.getByRole('button', { name: 'Close toast' }))
  })
  await waitFor(() =>
    expect(screen.queryByText('Key revoked') === null).toBe(true)
  )
})
