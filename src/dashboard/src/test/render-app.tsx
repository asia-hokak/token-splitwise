import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import { RouterProvider, createMemoryHistory } from '@tanstack/react-router'
import { render } from '@testing-library/react'
import type { components } from '@token-splitwise/sdk'
import { createAppRouter } from '@/lib/router'

export const testUser: components['schemas']['User'] = {
  id: 'u_1',
  handle: 'alice',
  display_name: 'Alice',
  created_at: '2026-01-01T00:00:00Z',
}

export function renderApp(path: string) {
  const queryClient = new QueryClient({
    defaultOptions: { queries: { retry: false } },
  })
  const router = createAppRouter({
    queryClient,
    history: createMemoryHistory({ initialEntries: [path] }),
  })
  render(
    <QueryClientProvider client={queryClient}>
      <RouterProvider router={router} />
    </QueryClientProvider>
  )
  return { router, queryClient }
}
