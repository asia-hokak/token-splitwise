import { mockFetch } from '@/test/fetch-mock'
import { renderApp, testUser } from '@/test/render-app'
import {
  act,
  cleanup,
  fireEvent,
  screen,
  waitFor,
  within,
} from '@testing-library/react'
import { describe, expect, test } from 'bun:test'

class FakeEventSource {
  static readonly CLOSED = 2
  static instances: FakeEventSource[] = []
  readyState = 0
  onopen = null
  onmessage = null
  onerror = null

  constructor(readonly url: string) {
    FakeEventSource.instances.push(this)
  }

  close() {
    this.readyState = FakeEventSource.CLOSED
  }
}

const zero = { amount: '0', currency: 'USD' }
const noBalances = {
  total: zero,
  you_owe: zero,
  you_are_owed: zero,
  entries: [],
}

function renderAt(path: string) {
  mockFetch((request) => {
    const { pathname } = new URL(request.url)
    if (pathname === '/api/me') return Response.json(testUser)
    if (pathname === '/api/balances') return Response.json(noBalances)
    return Response.json({ items: [], next_cursor: null })
  })
  return renderApp(path).router
}

describe('app shell', () => {
  test('renders the landmarks, skip link and primary navigation', async () => {
    renderAt('/lend')
    await screen.findByRole('heading', { level: 1, name: 'Lend' })

    screen.getByRole('banner')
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

  test('the skip link moves keyboard focus into the main content', async () => {
    renderAt('/lend')
    await screen.findByRole('heading', { level: 1, name: 'Lend' })

    const skipLink = screen.getByRole('link', { name: 'Skip to main content' })
    skipLink.focus()
    fireEvent.click(skipLink)

    expect(document.activeElement?.id ?? '').toBe('content')
  })

  test('keeps one event stream open across pages and closes it on unmount', async () => {
    const realEventSource = globalThis.EventSource
    FakeEventSource.instances = []
    globalThis.EventSource = FakeEventSource as unknown as typeof EventSource
    try {
      const router = renderAt('/lend')
      await screen.findByRole('heading', { level: 1, name: 'Lend' })
      await act(async () => {
        router.history.push('/does-not-exist')
      })
      await screen.findByRole('heading', { level: 1, name: 'Page not found' })

      expect(FakeEventSource.instances.length).toBe(1)
      const [stream] = FakeEventSource.instances
      expect(stream?.url).toBe('http://dashboard.test/api/events')

      cleanup()
      expect(stream?.readyState).toBe(FakeEventSource.CLOSED)
    } finally {
      globalThis.EventSource = realEventSource
    }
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
    const previousUrl = window.location.href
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
      happyDOM.setURL(previousUrl)
    }
  })

  test('the mobile sidebar takes focus and returns it to its trigger', async () => {
    const { happyDOM } = window as unknown as {
      happyDOM: { setViewport: (size: { width: number }) => void }
    }
    const previousWidth = window.innerWidth
    happyDOM.setViewport({ width: 500 })
    try {
      renderAt('/lend')
      await screen.findByRole('heading', { level: 1, name: 'Lend' })
      const trigger = within(screen.getByRole('banner')).getByRole('button', {
        name: 'Toggle Sidebar',
      })
      trigger.focus()
      fireEvent.click(trigger)
      const sheet = await screen.findByRole('dialog', { name: 'Sidebar' })
      await waitFor(() =>
        expect(sheet.contains(document.activeElement)).toBe(true)
      )

      fireEvent.keyDown(document.activeElement!, { key: 'Escape' })
      await waitFor(() =>
        expect(screen.queryByRole('dialog') === null).toBe(true)
      )
      await waitFor(() => expect(document.activeElement === trigger).toBe(true))
    } finally {
      happyDOM.setViewport({ width: previousWidth })
    }
  })

  test.each([
    ['/lend', 'Lend', 'Lend'],
    ['/does-not-exist', 'Borrow', 'Page not found'],
  ])(
    'the mobile menu opened on %s focuses the %s link',
    async (path, focused, heading) => {
      const { happyDOM } = window as unknown as {
        happyDOM: { setViewport: (size: { width: number }) => void }
      }
      const previousWidth = window.innerWidth
      happyDOM.setViewport({ width: 390 })
      try {
        renderAt(path)
        await screen.findByRole('heading', { level: 1, name: heading })
        fireEvent.click(
          within(screen.getByRole('banner')).getByRole('button', {
            name: 'Toggle Sidebar',
          })
        )
        const sheet = await screen.findByRole('dialog', { name: 'Sidebar' })
        const link = within(
          within(sheet).getByRole('navigation', { name: 'Primary' })
        ).getByRole('link', { name: focused })
        await waitFor(() => expect(document.activeElement === link).toBe(true))
      } finally {
        happyDOM.setViewport({ width: previousWidth })
      }
    }
  )

  test.each([
    ['/borrow', 'Borrow'],
    ['/lend', 'Lend'],
    ['/splitwise', 'Splitwise'],
    ['/notifications', 'Notifications'],
    ['/settings', 'Settings'],
  ])('%s titles its header with the only h1', async (path, title) => {
    renderAt(path)
    const heading = await screen.findByRole('heading', {
      level: 1,
      name: title,
    })
    const banner = screen.getByRole('banner')
    expect(banner.contains(heading)).toBe(true)
    expect(screen.getAllByRole('heading', { level: 1 }).length).toBe(1)
    within(banner).getByRole('button', { name: /^Search/ })
  })

  test('an unknown route renders the 404 page inside the shell', async () => {
    renderAt('/does-not-exist')
    await screen.findByRole('heading', { level: 1, name: 'Page not found' })
    screen.getByRole('navigation', { name: 'Primary' })
  })
})
