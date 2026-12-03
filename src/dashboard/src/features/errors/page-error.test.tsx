import { Route as LendRoute } from '@/routes/_authenticated/lend'
import { Route as SignInRoute } from '@/routes/sign-in'
import { mockFetch } from '@/test/fetch-mock'
import { renderApp, testUser } from '@/test/render-app'
import { fireEvent, screen } from '@testing-library/react'
import { afterEach, beforeEach, describe, expect, spyOn, test } from 'bun:test'
import { SignIn } from '@/features/auth/sign-in'
import { Lend } from '@/features/lend'

const DETAIL = 'internal detail 42'
const PAGE_COPY = 'Something went wrong on this page'
const SESSION_COPY = 'We could not check your session.'

let crashing = true
function Crashing() {
  if (crashing) throw new Error(DETAIL)
  return <h1>Recovered</h1>
}

function serve(me: () => Response) {
  mockFetch((request) =>
    new URL(request.url).pathname === '/api/me'
      ? me()
      : Response.json({ items: [], next_cursor: null })
  )
}

const pageText = () => document.body.textContent ?? ''

// React reports every caught render error to console.error.
let quiet: ReturnType<typeof spyOn>
beforeEach(() => {
  crashing = true
  quiet = spyOn(console, 'error').mockImplementation(() => {})
})
afterEach(() => {
  quiet.mockRestore()
  LendRoute.update({ component: Lend })
  SignInRoute.update({ component: SignIn })
})

describe('page error', () => {
  // Must stay first: React.lazy caches the shell chunk once it has loaded.
  test('shows the copy before the shell header chunk has loaded', async () => {
    let copyBeforeHeader = false
    const observer = new MutationObserver(() => {
      if (pageText().includes(PAGE_COPY) && !document.querySelector('header')) {
        copyBeforeHeader = true
      }
    })
    observer.observe(document.body, { childList: true, subtree: true })
    try {
      LendRoute.update({ component: Crashing })
      serve(() => Response.json(testUser))
      renderApp('/lend')

      await screen.findByRole('banner')
      expect(copyBeforeHeader).toBe(true)
      expect(pageText().includes(PAGE_COPY)).toBe(true)
    } finally {
      observer.disconnect()
    }
  })

  test('a page crash shows the page error inside the shell, without error text', async () => {
    LendRoute.update({ component: Crashing })
    serve(() => Response.json(testUser))
    renderApp('/lend')

    await screen.findByRole('heading', { level: 1, name: PAGE_COPY })
    expect(pageText().includes(SESSION_COPY)).toBe(false)
    expect(pageText().includes(DETAIL)).toBe(false)
    expect(screen.queryByRole('navigation', { name: 'Primary' }) !== null).toBe(
      true
    )
  })

  test('Try again renders the page once it stops throwing', async () => {
    LendRoute.update({ component: Crashing })
    serve(() => Response.json(testUser))
    renderApp('/lend')
    await screen.findByRole('heading', { level: 1, name: PAGE_COPY })

    crashing = false
    fireEvent.click(screen.getByRole('button', { name: 'Try again' }))

    await screen.findByRole('heading', { level: 1, name: 'Recovered' })
  })

  test('a crash on sign-in shows the page error, not the raw router error', async () => {
    SignInRoute.update({ component: Crashing })
    serve(() => new Response(null, { status: 401 }))
    renderApp('/sign-in')

    await screen.findByRole('heading', { level: 1, name: PAGE_COPY })
    expect(pageText().includes('Something went wrong!')).toBe(false)
    expect(pageText().includes(DETAIL)).toBe(false)
  })

  test('a failed session check still shows the session error', async () => {
    serve(() => new Response(null, { status: 503 }))
    renderApp('/lend')

    await screen.findByText(SESSION_COPY)
    expect(pageText().includes(PAGE_COPY)).toBe(false)
  })
})
