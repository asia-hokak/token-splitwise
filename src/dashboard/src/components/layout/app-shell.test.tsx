import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import { RouterProvider, createMemoryHistory } from '@tanstack/react-router'
import { fireEvent, render, screen, within } from '@testing-library/react'
import { describe, expect, test } from 'bun:test'
import { createAppRouter } from '@/lib/router'

function renderAt(path: string) {
  const router = createAppRouter(
    createMemoryHistory({ initialEntries: [path] })
  )
  const queryClient = new QueryClient({
    defaultOptions: { queries: { retry: false } },
  })
  render(
    <QueryClientProvider client={queryClient}>
      <RouterProvider router={router} />
    </QueryClientProvider>
  )
  return router
}

describe('app shell', () => {
  test('renders the landmarks, skip link and primary navigation', async () => {
    renderAt('/lend')
    await screen.findByRole('heading', { level: 1, name: 'Lend' })

    expect(screen.getByRole('banner')).toBeDefined()
    const main = screen.getByRole('main')
    expect(main.id).toBe('content')

    const skipLink = screen.getByRole('link', { name: 'Skip to main content' })
    expect(skipLink.getAttribute('href')).toBe('#content')

    const nav = screen.getByRole('navigation', { name: 'Primary' })
    const links = within(nav).getAllByRole('link')
    expect(links.map((link) => link.textContent)).toEqual([
      'Borrow',
      'Lend',
      'Splitwise',
      'Notifications',
      'Settings',
    ])
    expect(links.map((link) => link.getAttribute('href'))).toEqual([
      '/borrow',
      '/lend',
      '/splitwise',
      '/notifications',
      '/settings',
    ])
    expect(
      within(nav)
        .getByRole('link', { name: 'Lend' })
        .getAttribute('aria-current')
    ).toBe('page')
  })

  test('placeholder pages say they are not implemented yet', async () => {
    renderAt('/splitwise')
    await screen.findByRole('heading', { level: 1, name: 'Splitwise' })
    expect(screen.getByText('Not implemented yet')).toBeDefined()
  })

  test('the index route redirects to Borrow', async () => {
    const router = renderAt('/')
    await screen.findByRole('heading', { level: 1, name: 'Borrow' })
    expect(router.state.location.pathname).toBe('/borrow')
  })

  test('toggling the sidebar sets no cookie', async () => {
    // happy-dom keeps no cookies on about:blank; its `happyDOM` API is untyped.
    const { happyDOM } = window as unknown as {
      happyDOM: { setURL: (url: string) => void }
    }
    happyDOM.setURL('http://localhost/')
    try {
      renderAt('/lend')
      await screen.findByRole('heading', { level: 1, name: 'Lend' })
      const sidebar = () =>
        document.querySelector('[data-slot=sidebar][data-state]')

      expect(sidebar()?.getAttribute('data-state')).toBe('expanded')
      const banner = screen.getByRole('banner')
      fireEvent.click(
        within(banner).getByRole('button', { name: 'Toggle Sidebar' })
      )
      expect(sidebar()?.getAttribute('data-state')).toBe('collapsed')
      expect(document.cookie).toBe('')
    } finally {
      happyDOM.setURL('about:blank')
    }
  })

  test('an unknown route renders the 404 page inside the shell', async () => {
    renderAt('/does-not-exist')
    await screen.findByRole('heading', { level: 1, name: 'Page not found' })
    expect(screen.getByRole('navigation', { name: 'Primary' })).toBeDefined()
  })
})
