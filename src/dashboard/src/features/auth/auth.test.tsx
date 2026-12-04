import { describedText } from '@/test/aria'
import { mockFetch } from '@/test/fetch-mock'
import { renderApp, testUser } from '@/test/render-app'
import { setSecureContext } from '@/test/secure-context'
import { act, fireEvent, screen, waitFor, within } from '@testing-library/react'
import { ApiError, type components } from '@token-splitwise/sdk'
import { afterEach, describe, expect, mock, spyOn, test } from 'bun:test'
import { toast } from 'sonner'
import { NetworkError } from '@/lib/api'
import { safeRedirect } from '@/lib/session'
import {
  OPENCODE_MODE_STORAGE_KEY,
  OPENCODE_PALETTE_STORAGE_KEY,
} from '@/components/theme-provider'
import { authErrorMessage } from './auth-form'

type Route = (request: Request) => Response | Promise<Response>

function routes(table: Record<string, Route>) {
  const requests: Request[] = []
  mockFetch((request) => {
    requests.push(request)
    const key = `${request.method} ${new URL(request.url).pathname}`
    const route = table[key]
    if (!route) throw new Error(`No route for ${key}`)
    return route(request)
  })
  return requests
}

afterEach(() => mock.restore())

const unauthorized = () =>
  Response.json(
    { error: { code: 'unauthenticated', message: 'Sign in first.' } },
    { status: 401 }
  )

const session = () =>
  Response.json({ expires_at: '2026-12-31T00:00:00Z', user: testUser })

function fillSignIn(handle: string, password: string) {
  fireEvent.change(screen.getByLabelText('Handle'), {
    target: { value: handle },
  })
  fireEvent.change(screen.getByLabelText('Password'), {
    target: { value: password },
  })
  fireEvent.click(screen.getByRole('button', { name: 'Sign in' }))
}

function fillSignUp() {
  fireEvent.change(screen.getByLabelText('Display name'), {
    target: { value: 'Alice' },
  })
  fireEvent.change(screen.getByLabelText('Handle'), {
    target: { value: 'alice' },
  })
  fireEvent.change(screen.getByLabelText('Password'), {
    target: { value: 'correct horse battery' },
  })
  fireEvent.change(screen.getByLabelText('Confirm password'), {
    target: { value: 'correct horse battery' },
  })
  fireEvent.click(screen.getByRole('button', { name: 'Create account' }))
}

async function signInPage(path = '/sign-in') {
  const app = renderApp(path)
  await screen.findByRole('heading', { level: 1, name: 'Sign in' })
  return app
}

describe('sign in', () => {
  test('signs in with a cookie session and returns to the redirect', async () => {
    let signedIn = false
    const requests = routes({
      'GET /api/me': () =>
        signedIn ? Response.json(testUser) : unauthorized(),
      'POST /api/auth/login': () => {
        signedIn = true
        return session()
      },
    })
    const { router, queryClient } = await signInPage(
      '/sign-in?redirect=%2Flend'
    )

    fillSignIn('alice', 'secret-password')

    await screen.findByRole('heading', { level: 1, name: 'Lend' })
    expect(router.state.location.pathname).toBe('/lend')
    expect(queryClient.getQueryData(['me'])).toEqual(testUser)
    screen.getByText('@alice')

    const login = requests.find((r) => r.url.endsWith('/auth/login'))
    expect(await login?.json()).toEqual({
      handle: 'alice',
      password: 'secret-password',
      session_mode: 'cookie',
    })
    expect(login?.credentials).toBe('include')
    expect(login?.headers.get('Authorization')).toBeNull()
    expect(localStorage.length).toBe(0)
    expect(sessionStorage.length).toBe(0)
  })

  test('a wrong password says the credentials are incorrect', async () => {
    routes({
      'GET /api/me': unauthorized,
      'POST /api/auth/login': unauthorized,
    })
    const { router } = await signInPage()

    fillSignIn('alice', 'wrong-password')

    expect((await screen.findByRole('alert')).textContent).toBe(
      'Handle or password is incorrect.'
    )
    expect(router.state.location.pathname).toBe('/sign-in')
  })

  test('a wrong password marks both fields invalid until the next submit', async () => {
    let attempts = 0
    routes({
      'GET /api/me': unauthorized,
      'POST /api/auth/login': () =>
        ++attempts === 1
          ? unauthorized()
          : Response.json(
              { error: { code: 'rate_limited', message: 'Slow down.' } },
              { status: 429 }
            ),
    })
    await signInPage()
    const fields = () => [
      screen.getByLabelText('Handle'),
      screen.getByLabelText('Password'),
    ]

    fillSignIn('alice', 'wrong-password')
    await screen.findByText('Handle or password is incorrect.')
    for (const field of fields()) {
      expect(field.getAttribute('aria-invalid')).toBe('true')
      expect(describedText(field)).toBe('Handle or password is incorrect.')
    }

    fillSignIn('alice', 'another-password')
    await screen.findByText('Too many attempts. Wait a moment and try again.')
    for (const field of fields()) {
      expect(field.getAttribute('aria-invalid')).toBe('false')
    }
  })

  test('rate limiting tells the user how long to wait', async () => {
    routes({
      'GET /api/me': unauthorized,
      'POST /api/auth/login': () =>
        Response.json(
          { error: { code: 'rate_limited', message: 'Slow down.' } },
          { status: 429, headers: { 'Retry-After': '30' } }
        ),
    })
    await signInPage()

    fillSignIn('alice', 'secret-password')

    expect((await screen.findByRole('alert')).textContent).toBe(
      'Too many attempts. Try again in 30 seconds.'
    )
  })

  test.each([
    [
      403,
      'forbidden',
      'request origin is not allowed',
      "This server doesn't accept sign-ins from this address. Open Token Splitwise at its configured address.",
    ],
    [
      503,
      'server_busy',
      'busy',
      'The server is busy. Try again in a few seconds.',
    ],
  ])('a %i says what to do', async (status, code, message, expected) => {
    routes({
      'GET /api/me': unauthorized,
      'POST /api/auth/login': () =>
        Response.json({ error: { code, message } }, { status }),
    })
    await signInPage()

    fillSignIn('alice', 'secret-password')

    expect((await screen.findByRole('alert')).textContent).toBe(expected)
  })

  test('a 400 with field messages lands on the fields', async () => {
    routes({
      'GET /api/me': unauthorized,
      'POST /api/auth/login': () =>
        Response.json(
          {
            error: {
              code: 'validation_failed',
              message: 'Invalid.',
              fields: { handle: 'Handle is not valid.' },
            },
          },
          { status: 400 }
        ),
    })
    await signInPage()

    fillSignIn('alice', 'secret-password')

    await screen.findByText('Handle is not valid.')
  })

  test('submit stays disabled while the request is pending', async () => {
    let respond: (response: Response) => void = () => {}
    routes({
      'GET /api/me': unauthorized,
      'POST /api/auth/login': () =>
        new Promise<Response>((resolve) => {
          respond = resolve
        }),
    })
    await signInPage()

    fillSignIn('alice', 'secret-password')

    await waitFor(() =>
      expect(
        screen.getByRole<HTMLButtonElement>('button', { name: 'Sign in' })
          .disabled
      ).toBe(true)
    )
    await act(async () => respond(unauthorized()))
    await screen.findByRole('alert')
    expect(
      screen.getByRole<HTMLButtonElement>('button', { name: 'Sign in' })
        .disabled
    ).toBe(false)
  })

  test('validates the handle before calling the server', async () => {
    const requests = routes({ 'GET /api/me': unauthorized })
    await signInPage()

    fillSignIn('Alice!', 'secret-password')

    await screen.findByText(
      'Handle must be 3 to 32 lowercase letters, digits or underscores.'
    )
    expect(requests.some((r) => r.url.endsWith('/auth/login'))).toBe(false)
  })

  test('a signed-in user visiting sign-in is sent home', async () => {
    routes({ 'GET /api/me': () => Response.json(testUser) })
    const { router } = renderApp('/sign-in')

    await screen.findByRole('heading', { level: 1, name: 'Borrow' })
    expect(router.state.location.pathname).toBe('/borrow')
  })

  test.each([
    ['/sign-in?redirect=%2Flend', '/lend'],
    ['/sign-up?redirect=%2Flend', '/lend'],
    ['/sign-in?redirect=%2F%2Fevil.example', '/borrow'],
  ])('a signed-in user visiting %s lands on %s', async (path, expected) => {
    routes({ 'GET /api/me': () => Response.json(testUser) })
    const { router } = renderApp(path)

    await waitFor(() => expect(router.state.location.pathname).toBe(expected))
    expect(router.state.location.search).toEqual({})
  })
})

describe('sign up', () => {
  test('a taken handle is reported on the handle field', async () => {
    routes({
      'GET /api/me': unauthorized,
      'POST /api/auth/register': () =>
        Response.json(
          { error: { code: 'conflict', message: 'Taken.' } },
          { status: 409 }
        ),
    })
    renderApp('/sign-up')
    await screen.findByRole('heading', { level: 1, name: 'Create an account' })

    fillSignUp()

    await screen.findByText('That handle is already taken. Choose another one.')
  })

  test('an origin the server does not allow is explained', async () => {
    routes({
      'GET /api/me': unauthorized,
      'POST /api/auth/register': () =>
        Response.json(
          {
            error: {
              code: 'forbidden',
              message: 'request origin is not allowed',
            },
          },
          { status: 403 }
        ),
    })
    renderApp('/sign-up')
    await screen.findByRole('heading', { level: 1, name: 'Create an account' })

    fillSignUp()

    await screen.findByText(
      "This server doesn't accept sign-ins from this address. Open Token Splitwise at its configured address."
    )
  })

  test('creates the account with a cookie session and signs in', async () => {
    let signedIn = false
    const requests = routes({
      'GET /api/me': () =>
        signedIn ? Response.json(testUser) : unauthorized(),
      'POST /api/auth/register': () => {
        signedIn = true
        return session()
      },
    })
    const { router } = renderApp('/sign-up')
    await screen.findByRole('heading', { level: 1, name: 'Create an account' })

    fillSignUp()

    await screen.findByRole('heading', { level: 1, name: 'Borrow' })
    expect(router.state.location.pathname).toBe('/borrow')
    const register = requests.find((r) => r.url.endsWith('/auth/register'))
    expect(await register?.json()).toEqual({
      display_name: 'Alice',
      handle: 'alice',
      password: 'correct horse battery',
      session_mode: 'cookie',
    })
  })
})

// The next mark-all-read gets a 401, as if the session cookie were gone.
function notificationsThenUnauthorized() {
  let expired = false
  routes({
    'GET /api/me': () => (expired ? unauthorized() : Response.json(testUser)),
    'GET /api/notifications': () =>
      Response.json({
        items: [
          {
            id: 'n_1',
            kind: 'share_created',
            title: 'Bob shared Claude with you',
            created_at: '2026-11-29T10:00:00Z',
          },
        ],
        next_cursor: null,
      }),
    'POST /api/notifications/read': () => {
      expired = true
      return Response.json(
        {
          error: {
            code: 'unauthenticated',
            message: 'missing or invalid credentials',
          },
        },
        { status: 401 }
      )
    },
  })
}

describe('route guard', () => {
  test('a missing session redirects to sign-in and keeps the path', async () => {
    routes({ 'GET /api/me': unauthorized })
    const { router } = renderApp('/lend?tab=active')

    await screen.findByRole('heading', { level: 1, name: 'Sign in' })
    expect(router.state.location.pathname).toBe('/sign-in')
    expect(router.state.location.search).toEqual({
      redirect: '/lend?tab=active',
    })
  })

  test('a server failure shows a retry instead of redirecting', async () => {
    let healthy = false
    routes({
      'GET /api/me': () =>
        healthy ? Response.json(testUser) : new Response(null, { status: 503 }),
    })
    const { router } = renderApp('/lend')

    await screen.findByText('We could not check your session.')
    expect(router.state.location.pathname).toBe('/lend')

    healthy = true
    fireEvent.click(screen.getByRole('button', { name: 'Try again' }))
    await screen.findByRole('heading', { level: 1, name: 'Lend' })
  })

  test.each([
    [
      'a server failure',
      () =>
        Response.json(
          { error: { code: 'internal', message: 'internal server error' } },
          { status: 500 }
        ),
      'The server hit a problem. Try again in a moment.',
    ],
    [
      'a network failure',
      () => {
        throw new TypeError('Failed to fetch')
      },
      "Can't reach the server. Check your connection and try again.",
    ],
  ])('%s checking the session says why', async (_, me, reason) => {
    routes({ 'GET /api/me': me })
    renderApp('/lend')

    const alert = (
      await screen.findByText('We could not check your session.')
    ).closest('[role=alert]')
    expect(alert?.textContent).toContain(reason)
    screen.getByRole('button', { name: 'Try again' })
  })

  test('an expired session sends the user to sign-in once', async () => {
    routes({ 'GET /api/me': () => Response.json(testUser) })
    const { router, queryClient } = renderApp('/lend')
    await screen.findByRole('heading', { level: 1, name: 'Lend' })
    const navigate = spyOn(router, 'navigate')
    routes({ 'GET /api/me': unauthorized })

    const expired = () =>
      Promise.reject(new ApiError(401, 'unauthenticated', 'Expired.'))
    await act(async () => {
      await Promise.allSettled([
        queryClient.fetchQuery({ queryKey: ['a'], queryFn: expired }),
        queryClient.fetchQuery({ queryKey: ['b'], queryFn: expired }),
      ])
    })

    await screen.findByRole('heading', { level: 1, name: 'Sign in' })
    expect(router.state.location.search).toEqual({ redirect: '/lend' })
    expect(
      navigate.mock.calls.filter(([options]) => options.to === '/sign-in')
    ).toHaveLength(1)
    await screen.findByText('Your session has expired. Sign in again.')
    await waitFor(() =>
      expect(queryClient.getQueryCache().getAll().length).toBe(0)
    )
  })

  test('a session that expires during an action toasts once', async () => {
    notificationsThenUnauthorized()
    renderApp('/notifications')
    const toastError = spyOn(toast, 'error')

    const markAll = await screen.findByRole('button', {
      name: 'Mark all as read',
    })
    await act(async () => {
      fireEvent.click(markAll)
    })

    await screen.findByRole('heading', { level: 1, name: 'Sign in' })
    expect(toastError.mock.calls).toEqual([
      ['Your session has expired. Sign in again.'],
    ])
  })
})

const insecureOrigin =
  "This address isn't secure (plain http), so your browser can't keep you signed in. Open Token Splitwise over https."

describe('insecure origin', () => {
  const authPages = [
    ['/sign-in', 'Sign in', 'Sign in'],
    ['/sign-up', 'Create an account', 'Create account'],
  ]

  test.each(authPages)(
    '%s says why signing in cannot work',
    async (path, title, submit) => {
      setSecureContext(false)
      routes({ 'GET /api/me': unauthorized })
      renderApp(path)
      await screen.findByRole('heading', { level: 1, name: title })

      expect(screen.getByRole('alert').textContent).toBe(insecureOrigin)
      expect(
        screen.getByRole('button', { name: submit }).hasAttribute('disabled')
      ).toBe(false)
    }
  )

  test.each(authPages)(
    '%s shows no notice on a secure origin',
    async (path, title) => {
      setSecureContext(true)
      routes({ 'GET /api/me': unauthorized })
      renderApp(path)
      await screen.findByRole('heading', { level: 1, name: title })

      expect(screen.queryByRole('alert') === null).toBe(true)
    }
  )

  const originNotAllowed =
    "This server doesn't accept sign-ins from this address. Open Token Splitwise at its configured address."
  const forbidden = () =>
    Response.json(
      {
        error: { code: 'forbidden', message: 'request origin is not allowed' },
      },
      { status: 403 }
    )
  const submitPages: [string, string, string, () => void][] = [
    [
      '/sign-in',
      'Sign in',
      'POST /api/auth/login',
      () => fillSignIn('alice', 'secret-password'),
    ],
    ['/sign-up', 'Create an account', 'POST /api/auth/register', fillSignUp],
  ]

  test.each(submitPages)(
    '%s shows only the 403 line when the server refuses this address',
    async (path, title, submit, fill) => {
      setSecureContext(false)
      routes({ 'GET /api/me': unauthorized, [submit]: forbidden })
      renderApp(path)
      await screen.findByRole('heading', { level: 1, name: title })
      screen.getByText(insecureOrigin)

      fill()

      await screen.findByText(originNotAllowed)
      expect(screen.getAllByRole('alert').map((a) => a.textContent)).toEqual([
        originNotAllowed,
      ])
    }
  )

  test.each(submitPages)(
    '%s on a secure origin still shows the 403 line alone',
    async (path, title, submit, fill) => {
      setSecureContext(true)
      routes({ 'GET /api/me': unauthorized, [submit]: forbidden })
      renderApp(path)
      await screen.findByRole('heading', { level: 1, name: title })

      fill()

      await screen.findByText(originNotAllowed)
      expect(screen.getAllByRole('alert').map((a) => a.textContent)).toEqual([
        originNotAllowed,
      ])
    }
  )

  test('the notice returns when the next submit clears the 403', async () => {
    setSecureContext(false)
    let attempts = 0
    routes({
      'GET /api/me': unauthorized,
      'POST /api/auth/login': () =>
        ++attempts === 1 ? forbidden() : unauthorized(),
    })
    await signInPage()

    fillSignIn('alice', 'secret-password')
    await screen.findByText(originNotAllowed)
    fillSignIn('alice', 'secret-password')

    await screen.findByText('Handle or password is incorrect.')
    expect(screen.getAllByRole('alert').map((a) => a.textContent)).toEqual([
      insecureOrigin,
      'Handle or password is incorrect.',
    ])
  })

  test.each([
    [
      'plain http',
      false,
      'Your account is ready. Sign in over https to use it.',
    ],
    ['https', true, 'Your account is ready.'],
  ])(
    'a new account on %s is told how to use it',
    async (_, secure, message) => {
      setSecureContext(secure)
      let signedIn = false
      routes({
        'GET /api/me': () =>
          signedIn ? Response.json(testUser) : unauthorized(),
        'POST /api/auth/register': () => {
          signedIn = true
          return session()
        },
      })
      renderApp('/sign-up')
      await screen.findByRole('heading', {
        level: 1,
        name: 'Create an account',
      })

      fillSignUp()

      await screen.findByText(message)
    }
  )

  test('a 401 during an action never says the session expired', async () => {
    setSecureContext(false)
    notificationsThenUnauthorized()
    renderApp('/notifications')

    const markAll = await screen.findByRole('button', {
      name: 'Mark all as read',
    })
    await act(async () => {
      fireEvent.click(markAll)
    })

    await screen.findByRole('heading', { level: 1, name: 'Sign in' })
    expect(screen.getAllByText(insecureOrigin).length).toBe(1)
    expect(
      screen.queryByText('Your session has expired. Sign in again.') === null
    ).toBe(true)
  })
})

describe('authErrorMessage', () => {
  test('a network failure says the server could not be reached', () => {
    expect(
      authErrorMessage(new NetworkError(new TypeError('Failed to fetch')))
    ).toBe(
      'We could not reach the server. Check your connection and try again.'
    )
  })

  test("a code bug's TypeError is not called a network failure", () => {
    expect(authErrorMessage(new TypeError('x is not a function'))).toBe(
      'Something went wrong. Try again.'
    )
  })
})

describe('open redirect', () => {
  test.each([
    ['//evil.example/path'],
    ['/\\evil.example'],
    ['/\t/evil.example'],
    ['/.//evil.example'],
    ['/a/..//evil.example'],
    ['https://evil.example/'],
    ['javascript:alert(1)'],
    ['lend'],
    [''],
    ['/%2F%2Fevil.example'],
    ['/%2f%2fevil.example'],
    ['/%5Cevil.example'],
    ['/%5cevil.example'],
    ['/%252F%252Fevil.example'],
    ['/%255Cevil.example'],
    ['/lend/%E0%A4%A'],
  ])('rejects %p', (value) => {
    expect(safeRedirect(value)).toBeUndefined()
  })

  test('rejects non-strings', () => {
    expect(safeRedirect(42)).toBeUndefined()
    expect(safeRedirect(undefined)).toBeUndefined()
  })

  test('keeps an in-app path with its query and hash', () => {
    expect(safeRedirect('/lend?tab=active#top')).toBe('/lend?tab=active#top')
  })

  test('keeps in-app paths with an encoded segment or query', () => {
    expect(safeRedirect('/lend?tab=shares')).toBe('/lend?tab=shares')
    expect(safeRedirect('/groups/abc%20def')).toBe('/groups/abc%20def')
    expect(safeRedirect('/borrow?q=a%2Fb')).toBe('/borrow?q=a%2Fb')
  })

  test('signing in with an off-site redirect lands at home', async () => {
    let signedIn = false
    routes({
      'GET /api/me': () =>
        signedIn ? Response.json(testUser) : unauthorized(),
      'POST /api/auth/login': () => {
        signedIn = true
        return session()
      },
    })
    const { router } = await signInPage(
      `/sign-in?redirect=${encodeURIComponent('//evil.example')}`
    )
    expect(router.state.matches.at(-1)?.search).toEqual({})

    fillSignIn('alice', 'secret-password')

    await screen.findByRole('heading', { level: 1, name: 'Borrow' })
    expect(router.state.location.pathname).toBe('/borrow')
  })
})

describe('sign out', () => {
  test.each([
    ['revoked', () => new Response(null, { status: 204 })],
    ['already expired', unauthorized],
  ])(
    'a %s session clears the cache and returns to sign-in',
    async (_, logout) => {
      let signedIn = true
      const requests = routes({
        'GET /api/me': () =>
          signedIn ? Response.json(testUser) : unauthorized(),
        'POST /api/auth/logout': () => {
          signedIn = false
          return logout()
        },
      })
      const { router, queryClient } = renderApp('/lend')
      await screen.findByRole('heading', { level: 1, name: 'Lend' })
      queryClient.setQueryData(['shares'], ['cached'])
      const toastError = spyOn(toast, 'error')

      fireEvent.keyDown(screen.getByRole('button', { name: /Alice/ }), {
        key: 'Enter',
      })
      fireEvent.click(await screen.findByRole('menuitem', { name: 'Sign out' }))

      await screen.findByRole('heading', { level: 1, name: 'Sign in' })
      expect(router.state.location.pathname).toBe('/sign-in')
      await waitFor(() =>
        expect(queryClient.getQueryCache().getAll().length).toBe(0)
      )
      expect(toastError).not.toHaveBeenCalled()
      expect(requests.some((r) => r.url.endsWith('/auth/logout'))).toBe(true)
    }
  )

  test.each([
    [
      'a network failure',
      () => {
        throw new TypeError('Failed to fetch')
      },
      "Can't reach the server. Check your connection and try again.",
    ],
    [
      'a server failure',
      () =>
        Response.json(
          { error: { code: 'internal', message: 'internal server error' } },
          { status: 500 }
        ),
      'The server hit a problem. Try again in a moment.',
    ],
  ])('%s keeps the user signed in and says why', async (_, logout, reason) => {
    routes({
      'GET /api/me': () => Response.json(testUser),
      'POST /api/auth/logout': logout,
    })
    const { router, queryClient } = renderApp('/lend')
    await screen.findByRole('heading', { level: 1, name: 'Lend' })

    fireEvent.keyDown(screen.getByRole('button', { name: /Alice/ }), {
      key: 'Enter',
    })
    fireEvent.click(await screen.findByRole('menuitem', { name: 'Sign out' }))

    await screen.findByText('We could not sign you out.')
    screen.getByText(reason)
    expect(router.state.location.pathname).toBe('/lend')
    expect(queryClient.getQueryData(['me'])).toEqual(testUser)
  })
})

describe('the theme followed from OpenCode', () => {
  const bob = { ...testUser, id: 'u_2', handle: 'bob', display_name: 'Bob' }
  const dracula = () =>
    Response.json({
      theme: 'dracula',
      mode: 'dark',
      updated_at: '2026-12-04T10:00:00Z',
    })
  const nothingReported = () =>
    Response.json({ theme: null, mode: null, updated_at: null })

  const followed = () => [
    document.documentElement.getAttribute('data-theme'),
    localStorage.getItem(OPENCODE_PALETTE_STORAGE_KEY),
    localStorage.getItem(OPENCODE_MODE_STORAGE_KEY),
  ]
  const followingDracula = () =>
    waitFor(() => expect(followed()).toEqual(['dracula', 'dracula', 'dark']))

  test('signing out forgets it, so the next account never sees it', async () => {
    let user: components['schemas']['User'] | null = testUser
    let releaseBob = () => {}
    routes({
      'GET /api/me': () => (user ? Response.json(user) : unauthorized()),
      'GET /api/me/preferences': () =>
        user === testUser
          ? dracula()
          : new Promise<Response>((resolve) => {
              releaseBob = () => resolve(nothingReported())
            }),
      'POST /api/auth/logout': () => {
        user = null
        return new Response(null, { status: 204 })
      },
      'POST /api/auth/login': () => {
        user = bob
        return Response.json({ expires_at: '2026-12-31T00:00:00Z', user })
      },
    })
    renderApp('/lend')
    await followingDracula()
    const seen: (string | null)[] = []
    const observer = new MutationObserver(() =>
      seen.push(document.documentElement.getAttribute('data-theme'))
    )
    observer.observe(document.documentElement, {
      attributeFilter: ['data-theme'],
    })

    fireEvent.keyDown(screen.getByRole('button', { name: /Alice/ }), {
      key: 'Enter',
    })
    fireEvent.click(await screen.findByRole('menuitem', { name: 'Sign out' }))
    await screen.findByRole('heading', { level: 1, name: 'Sign in' })
    expect(followed()).toEqual([null, null, null])

    fillSignIn('bob', 'secret-password')
    await screen.findByText('@bob')
    expect(followed()).toEqual([null, null, null])
    await act(async () => releaseBob())
    await waitFor(() => expect(seen.length).toBeGreaterThan(0))
    observer.disconnect()
    expect(seen).not.toContain('dracula')
    expect(followed()).toEqual([null, null, null])
  })

  test.each([
    ['/lend', 'Sign in'],
    ['/sign-in', 'Sign in'],
    ['/sign-up', 'Create an account'],
  ])(
    'a session that ended elsewhere is forgotten on reaching %s',
    async (path, heading) => {
      localStorage.setItem(OPENCODE_PALETTE_STORAGE_KEY, 'dracula')
      localStorage.setItem(OPENCODE_MODE_STORAGE_KEY, 'dark')
      routes({ 'GET /api/me': unauthorized })
      renderApp(path)

      await screen.findByRole('heading', { level: 1, name: heading })
      expect(followed()).toEqual([null, null, null])
    }
  )

  test('an expired session forgets it', async () => {
    routes({
      'GET /api/me': () => Response.json(testUser),
      'GET /api/me/preferences': dracula,
    })
    const { queryClient } = renderApp('/lend')
    await followingDracula()
    routes({ 'GET /api/me': unauthorized })

    await act(async () => {
      await queryClient
        .fetchQuery({
          queryKey: ['a'],
          queryFn: () =>
            Promise.reject(new ApiError(401, 'unauthenticated', 'Expired.')),
        })
        .catch(() => {})
    })

    await screen.findByRole('heading', { level: 1, name: 'Sign in' })
    expect(followed()).toEqual([null, null, null])
  })

  test('logging out other sessions keeps it', async () => {
    routes({
      'GET /api/me': () => Response.json(testUser),
      'GET /api/me/preferences': dracula,
      'POST /api/auth/logout-all': () => new Response(null, { status: 204 }),
    })
    renderApp('/settings')
    await followingDracula()

    fireEvent.click(
      await screen.findByRole('button', { name: 'Log out other sessions' })
    )
    const confirm = await screen.findByRole('alertdialog')
    fireEvent.click(
      within(confirm).getByRole('button', { name: 'Log out others' })
    )
    await screen.findByText('Signed out of every other session.')
    expect(followed()).toEqual(['dracula', 'dracula', 'dark'])
  })
})
