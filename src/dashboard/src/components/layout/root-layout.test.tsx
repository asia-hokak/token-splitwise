import {
  RouterProvider,
  createMemoryHistory,
  createRootRoute,
  createRouter,
} from '@tanstack/react-router'
import { render, screen } from '@testing-library/react'
import { afterEach, expect, test } from 'bun:test'
import { toast } from 'sonner'
import { RootLayout } from './root-layout'

afterEach(() => {
  toast.dismiss()
})

// Sign-in never toasts, so the toaster loads after first paint instead of
// riding in the entry chunk.
test('the root layout does not import sonner up front', async () => {
  const source = await Bun.file(`${import.meta.dir}/root-layout.tsx`).text()
  const staticImport = /(from |^import )'(@\/components\/ui\/sonner|sonner)'/m
  expect(staticImport.test(source)).toBe(false)
})

test('a toast raised before the toaster loads shows at the top centre', async () => {
  const router = createRouter({
    routeTree: createRootRoute({
      component: RootLayout,
      notFoundComponent: () => null,
    }),
    history: createMemoryHistory({ initialEntries: ['/'] }),
  })
  render(<RouterProvider router={router} />)

  toast('Session expired')

  const shown = await screen.findByText('Session expired')
  const toaster = shown.closest('[data-sonner-toaster]')
  expect(toaster?.getAttribute('data-y-position')).toBe('top')
  expect(toaster?.getAttribute('data-x-position')).toBe('center')
})
