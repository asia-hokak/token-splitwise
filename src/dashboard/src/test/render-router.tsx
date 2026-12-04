import {
  Outlet,
  RouterProvider,
  createMemoryHistory,
  createRootRoute,
  createRoute,
  createRouter,
} from '@tanstack/react-router'
import { render } from '@testing-library/react'
import { SidebarProvider } from '@/components/ui/sidebar'
import { ThemeProvider } from '@/components/theme-provider'

const paths = [
  '/borrow',
  '/lend',
  '/splitwise',
  '/notifications',
  '/settings',
] as const

// A bare router for shell-level components: each page renders only its path,
// so a test can read where navigation went without the app's data fetching.
export function renderWithRouter(shell: React.ReactNode, path = '/borrow') {
  const rootRoute = createRootRoute({
    component: () => (
      <ThemeProvider>
        <SidebarProvider>
          {shell}
          <Outlet />
        </SidebarProvider>
      </ThemeProvider>
    ),
  })
  const routes = paths.map((page) =>
    createRoute({
      getParentRoute: () => rootRoute,
      path: page,
      component: () => <p data-testid='page'>{page}</p>,
    })
  )
  const router = createRouter({
    routeTree: rootRoute.addChildren(routes),
    history: createMemoryHistory({ initialEntries: [path] }),
  })
  const view = render(<RouterProvider router={router} />)
  return { ...view, router }
}
