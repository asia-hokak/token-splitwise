import { mockFetch, serveRoutes } from '@/test/fetch-mock'
import { renderApp, testUser } from '@/test/render-app'
import {
  QueryClient,
  QueryClientProvider,
  focusManager,
} from '@tanstack/react-query'
import {
  act,
  cleanup,
  fireEvent,
  render,
  screen,
  waitFor,
} from '@testing-library/react'
import type { components } from '@token-splitwise/sdk'
import { afterEach, describe, expect, test } from 'bun:test'
import { Toaster } from '@/components/ui/sonner'
import {
  MATCH_OPENCODE_STORAGE_KEY,
  OPENCODE_MODE_STORAGE_KEY,
  OPENCODE_PALETTE_STORAGE_KEY,
  PALETTE_STORAGE_KEY,
  THEME_STORAGE_KEY,
  ThemeProvider,
  palettes,
} from '@/components/theme-provider'
import { ThemeSwitch } from '@/components/theme-switch'
import { preferencesQueryOptions, useOpenCodeTheme } from './use-opencode-theme'

type Preferences = components['schemas']['Preferences']

const initScript = await Bun.file(
  new URL('../../public/theme-init.js', import.meta.url)
).text()

const label = (id: string) => palettes.find((p) => p.value === id)?.label

const reported = (
  theme: string | null,
  mode: Preferences['mode']
): Preferences => ({
  theme,
  mode,
  updated_at: theme || mode ? '2026-12-04T10:00:00Z' : null,
})

let preferences = reported(null, null)
let requests = 0

function servePreferences() {
  requests = 0
  serveRoutes(
    { 'GET /api/me/preferences': () => Response.json(preferences) },
    () => {
      requests += 1
    }
  )
}

function FollowOpenCode() {
  useOpenCodeTheme()
  return null
}

// The app's staleTime, so a focus refetch is not just a stale-query refetch.
function renderFollowing() {
  const queryClient = new QueryClient({
    defaultOptions: { queries: { retry: false, staleTime: 30_000 } },
  })
  render(
    <QueryClientProvider client={queryClient}>
      <ThemeProvider>
        <FollowOpenCode />
        <ThemeSwitch />
        <Toaster />
      </ThemeProvider>
    </QueryClientProvider>
  )
  return queryClient
}

async function settled(queryClient: QueryClient) {
  await waitFor(() =>
    expect(
      queryClient.getQueryState(preferencesQueryOptions.queryKey)?.fetchStatus
    ).toBe('idle')
  )
}

async function refocusWindow() {
  await act(async () => {
    focusManager.setFocused(false)
    focusManager.setFocused(true)
  })
}

async function openMenu() {
  await act(async () => {
    fireEvent.keyDown(screen.getByRole('button', { name: 'Change theme' }), {
      key: 'Enter',
    })
  })
  await screen.findByRole('menu')
}

async function selectInMenu(item: () => HTMLElement) {
  await openMenu()
  await act(async () => {
    fireEvent.click(item())
  })
  // The menu has closed once focus is back on its trigger.
  const trigger = screen.getByRole('button', { name: 'Change theme' })
  await waitFor(() => expect(document.activeElement === trigger).toBe(true))
}

const choose = (name: string) =>
  selectInMenu(() => screen.getByRole('menuitemradio', { name }))

function matchItem() {
  return screen.getByRole('menuitemcheckbox', { name: 'Match OpenCode' })
}

function matchStatus() {
  const id = matchItem().getAttribute('aria-describedby')
  return id ? document.getElementById(id)?.textContent : undefined
}

const html = () => {
  const root = document.documentElement
  return {
    dataTheme: root.getAttribute('data-theme'),
    dark: root.classList.contains('dark'),
  }
}

afterEach(() => {
  focusManager.setFocused(undefined)
  document.documentElement.removeAttribute('data-theme')
})

describe('following OpenCode', () => {
  test('applies the theme and mode OpenCode reports by default', async () => {
    preferences = reported('catppuccin', 'dark')
    servePreferences()
    renderFollowing()

    await waitFor(() =>
      expect(html()).toEqual({ dataTheme: 'catppuccin', dark: true })
    )
    expect(localStorage.getItem(OPENCODE_PALETTE_STORAGE_KEY)).toBe(
      'catppuccin'
    )
    expect(localStorage.getItem(OPENCODE_MODE_STORAGE_KEY)).toBe('dark')
    expect(localStorage.getItem(PALETTE_STORAGE_KEY)).toBe(null)
    expect(localStorage.getItem(THEME_STORAGE_KEY)).toBe(null)
  })

  test('keeps the local theme when OpenCode has reported nothing', async () => {
    localStorage.setItem(PALETTE_STORAGE_KEY, 'nord')
    preferences = reported(null, null)
    servePreferences()
    const queryClient = renderFollowing()

    await settled(queryClient)
    expect(requests).toBe(1)
    expect(html()).toEqual({ dataTheme: 'nord', dark: false })
  })

  test('applies the mode alone when the theme is not one of ours', async () => {
    localStorage.setItem(PALETTE_STORAGE_KEY, 'catppuccin')
    localStorage.setItem(THEME_STORAGE_KEY, 'light')
    preferences = reported('opencode-classic', 'dark')
    servePreferences()
    renderFollowing()

    await waitFor(() =>
      expect(html()).toEqual({ dataTheme: 'catppuccin', dark: true })
    )
  })

  test('a window-focus refetch that brings a new theme applies it', async () => {
    preferences = reported('catppuccin', 'dark')
    servePreferences()
    renderFollowing()
    await waitFor(() =>
      expect(html()).toEqual({ dataTheme: 'catppuccin', dark: true })
    )

    preferences = reported('mono', 'light')
    await refocusWindow()
    await waitFor(() =>
      expect(html()).toEqual({ dataTheme: null, dark: false })
    )
    expect(requests).toBe(2)
  })

  const failures: [string, () => Response][] = [
    ['a 404', () => Response.json({ error: 'not_found' }, { status: 404 })],
    ['a 500', () => Response.json({ error: 'internal' }, { status: 500 })],
    [
      'a network error',
      () => {
        throw new TypeError('Failed to fetch')
      },
    ],
  ]
  for (const [name, respond] of failures)
    test(`${name} shows no toast and keeps the theme`, async () => {
      localStorage.setItem(PALETTE_STORAGE_KEY, 'catppuccin')
      localStorage.setItem(THEME_STORAGE_KEY, 'dark')
      serveRoutes({ 'GET /api/me/preferences': respond })
      const queryClient = renderFollowing()

      await waitFor(() =>
        expect(
          queryClient.getQueryState(preferencesQueryOptions.queryKey)?.status
        ).toBe('error')
      )
      expect(html()).toEqual({ dataTheme: 'catppuccin', dark: true })
      expect(document.querySelector('[data-sonner-toast]') === null).toBe(true)
    })

  test('the signed-in shell follows OpenCode', async () => {
    mockFetch((request) => {
      const { pathname } = new URL(request.url)
      if (pathname === '/api/me') return Response.json(testUser)
      if (pathname === '/api/me/preferences')
        return Response.json(reported('catppuccin', 'dark'))
      return Response.json({ items: [], next_cursor: null })
    })
    renderApp('/lend')

    await waitFor(() =>
      expect(html()).toEqual({ dataTheme: 'catppuccin', dark: true })
    )
    screen.getByRole('heading', { level: 1, name: 'Lend' })
  })
})

describe('the Match OpenCode setting', () => {
  test('is on, and says what it follows, once OpenCode has reported', async () => {
    preferences = reported('opencode', 'dark')
    servePreferences()
    renderFollowing()
    await waitFor(() =>
      expect(html()).toEqual({ dataTheme: 'oc-2', dark: true })
    )

    await openMenu()
    expect(matchItem().getAttribute('aria-checked')).toBe('true')
    expect(matchStatus()).toBe(`Following OpenCode: ${label('oc-2')}, dark`)
  })

  test('is off while OpenCode has reported nothing', async () => {
    preferences = reported(null, null)
    servePreferences()
    const queryClient = renderFollowing()
    await settled(queryClient)

    await openMenu()
    expect(matchItem().getAttribute('aria-checked')).toBe('false')
    expect(matchItem().hasAttribute('aria-describedby')).toBe(false)
  })

  test('a manual palette pick turns it off and keeps the mode on screen', async () => {
    preferences = reported('catppuccin', 'dark')
    servePreferences()
    renderFollowing()
    await waitFor(() =>
      expect(html()).toEqual({ dataTheme: 'catppuccin', dark: true })
    )

    await choose('Mono')
    expect(html()).toEqual({ dataTheme: null, dark: true })
    expect(localStorage.getItem(MATCH_OPENCODE_STORAGE_KEY)).toBe('off')
    expect(localStorage.getItem(PALETTE_STORAGE_KEY)).toBe('mono')
    await openMenu()
    expect(matchItem().getAttribute('aria-checked')).toBe('false')
  })

  test('a manual mode pick turns it off and keeps the palette on screen', async () => {
    preferences = reported('catppuccin', 'dark')
    servePreferences()
    renderFollowing()
    await waitFor(() =>
      expect(html()).toEqual({ dataTheme: 'catppuccin', dark: true })
    )

    await choose('Light')
    expect(html()).toEqual({ dataTheme: 'catppuccin', dark: false })
    expect(localStorage.getItem(MATCH_OPENCODE_STORAGE_KEY)).toBe('off')
    expect(localStorage.getItem(THEME_STORAGE_KEY)).toBe('light')
  })

  test('turning it back on from the keyboard reapplies what OpenCode reported', async () => {
    localStorage.setItem(MATCH_OPENCODE_STORAGE_KEY, 'off')
    localStorage.setItem(PALETTE_STORAGE_KEY, 'nord')
    preferences = reported('catppuccin', 'light')
    servePreferences()
    const queryClient = renderFollowing()
    await settled(queryClient)
    expect(html()).toEqual({ dataTheme: 'nord', dark: false })

    await openMenu()
    await act(async () => {
      fireEvent.keyDown(matchItem(), { key: 'Enter' })
    })
    expect(html()).toEqual({ dataTheme: 'catppuccin', dark: false })
    expect(localStorage.getItem(MATCH_OPENCODE_STORAGE_KEY)).toBe('on')
  })

  test('turned on before OpenCode has reported, it says so', async () => {
    preferences = reported(null, null)
    servePreferences()
    const queryClient = renderFollowing()
    await settled(queryClient)

    await selectInMenu(matchItem)
    await openMenu()
    expect(matchItem().getAttribute('aria-checked')).toBe('true')
    expect(matchStatus()).toBe('Waiting for OpenCode to report a theme')
  })

  test('while off, a window-focus refetch with a new theme is ignored', async () => {
    localStorage.setItem(MATCH_OPENCODE_STORAGE_KEY, 'off')
    localStorage.setItem(PALETTE_STORAGE_KEY, 'nord')
    preferences = reported('catppuccin', 'light')
    servePreferences()
    const queryClient = renderFollowing()
    await settled(queryClient)

    preferences = reported('mono', 'light')
    await refocusWindow()
    await waitFor(() => expect(requests).toBe(2))
    await settled(queryClient)
    expect(html()).toEqual({ dataTheme: 'nord', dark: false })
  })
})

describe('a theme OpenCode reports that we have no palette for', () => {
  for (const theme of ['opencode-classic', 'system', 'no-such-theme'])
    test(`${theme} keeps the palette followed so far and applies the mode`, async () => {
      preferences = reported('opencode', 'dark')
      servePreferences()
      renderFollowing()
      await waitFor(() =>
        expect(html()).toEqual({ dataTheme: 'oc-2', dark: true })
      )

      preferences = reported(theme, 'light')
      await refocusWindow()
      await waitFor(() =>
        expect(html()).toEqual({ dataTheme: 'oc-2', dark: false })
      )
      expect(localStorage.getItem(OPENCODE_PALETTE_STORAGE_KEY)).toBe('oc-2')
      expect(localStorage.getItem(OPENCODE_MODE_STORAGE_KEY)).toBe('light')
      await openMenu()
      expect(matchStatus()).toBe(
        "Following OpenCode's mode: light (theme not available here)"
      )

      document.documentElement.removeAttribute('data-theme')
      document.documentElement.className = ''
      new Function(initScript)()
      expect(html()).toEqual({ dataTheme: 'oc-2', dark: false })
    })
})

describe('when OpenCode has reported nothing', () => {
  test("another account's followed theme gives way to Mono", async () => {
    localStorage.setItem(OPENCODE_PALETTE_STORAGE_KEY, 'dracula')
    localStorage.setItem(OPENCODE_MODE_STORAGE_KEY, 'dark')
    preferences = reported(null, null)
    servePreferences()
    const queryClient = renderFollowing()
    await settled(queryClient)

    await waitFor(() =>
      expect(html()).toEqual({ dataTheme: null, dark: false })
    )
    expect(localStorage.getItem(OPENCODE_PALETTE_STORAGE_KEY)).toBe(null)
    expect(localStorage.getItem(OPENCODE_MODE_STORAGE_KEY)).toBe(null)
    await openMenu()
    expect(matchItem().getAttribute('aria-checked')).toBe('false')

    document.documentElement.className = 'dark'
    new Function(initScript)()
    expect(html()).toEqual({ dataTheme: null, dark: false })
  })

  test('cleared preferences fall back to the local choice', async () => {
    localStorage.setItem(PALETTE_STORAGE_KEY, 'nord')
    preferences = reported('dracula', 'dark')
    servePreferences()
    renderFollowing()
    await waitFor(() =>
      expect(html()).toEqual({ dataTheme: 'dracula', dark: true })
    )

    preferences = reported(null, null)
    await refocusWindow()
    await waitFor(() =>
      expect(html()).toEqual({ dataTheme: 'nord', dark: false })
    )
    expect(localStorage.getItem(OPENCODE_PALETTE_STORAGE_KEY)).toBe(null)
    await openMenu()
    expect(matchItem().getAttribute('aria-checked')).toBe('false')
  })

  test('with Match stored as on, it waits and shows the local choice', async () => {
    localStorage.setItem(MATCH_OPENCODE_STORAGE_KEY, 'on')
    localStorage.setItem(OPENCODE_PALETTE_STORAGE_KEY, 'dracula')
    localStorage.setItem(OPENCODE_MODE_STORAGE_KEY, 'dark')
    preferences = reported(null, null)
    servePreferences()
    renderFollowing()

    await waitFor(() =>
      expect(html()).toEqual({ dataTheme: null, dark: false })
    )
    await openMenu()
    expect(matchItem().getAttribute('aria-checked')).toBe('true')
    expect(matchStatus()).toBe('Waiting for OpenCode to report a theme')
  })

  test('a mode alone clears the followed palette and applies the mode', async () => {
    localStorage.setItem(PALETTE_STORAGE_KEY, 'nord')
    preferences = reported('dracula', 'dark')
    servePreferences()
    renderFollowing()
    await waitFor(() =>
      expect(html()).toEqual({ dataTheme: 'dracula', dark: true })
    )

    preferences = reported(null, 'light')
    await refocusWindow()
    await waitFor(() =>
      expect(html()).toEqual({ dataTheme: 'nord', dark: false })
    )
    await openMenu()
    expect(matchStatus()).toBe('Following OpenCode: light')
  })
})

describe('refetching when the window gets focus', () => {
  test('a window focus event alone refetches once and applies the result', async () => {
    preferences = reported('catppuccin', 'dark')
    servePreferences()
    const queryClient = renderFollowing()
    await settled(queryClient)

    preferences = reported('mono', 'light')
    await act(async () => {
      window.dispatchEvent(new Event('focus'))
    })
    await waitFor(() =>
      expect(html()).toEqual({ dataTheme: null, dark: false })
    )
    await settled(queryClient)
    expect(requests).toBe(2)
  })

  for (const [first, second] of [
    ['focus', 'visibilitychange'],
    ['visibilitychange', 'focus'],
  ] as const)
    test(`${first} then ${second} while the request is in flight make one request`, async () => {
      preferences = reported('catppuccin', 'dark')
      requests = 0
      let hold = false
      let release = () => {}
      serveRoutes(
        {
          'GET /api/me/preferences': () =>
            hold
              ? new Promise<Response>((resolve) => {
                  release = () => resolve(Response.json(preferences))
                })
              : Response.json(preferences),
        },
        () => {
          requests += 1
        }
      )
      const queryClient = renderFollowing()
      await settled(queryClient)

      hold = true
      await act(async () => {
        window.dispatchEvent(new Event(first))
      })
      await waitFor(() => expect(requests).toBe(2))
      await act(async () => {
        window.dispatchEvent(new Event(second))
      })
      await act(async () => {
        release()
      })
      await settled(queryClient)
      expect(requests).toBe(2)
    })

  test('visibilitychange on its own still refetches', async () => {
    preferences = reported('catppuccin', 'dark')
    servePreferences()
    const queryClient = renderFollowing()
    await settled(queryClient)

    await act(async () => {
      window.dispatchEvent(new Event('visibilitychange'))
    })
    await settled(queryClient)
    expect(requests).toBe(2)
  })

  test('no focus listener is left after unmount', async () => {
    const listening = new Set<unknown>()
    const realAdd = window.addEventListener
    const realRemove = window.removeEventListener
    window.addEventListener = function (
      this: Window,
      ...args: Parameters<Window['addEventListener']>
    ) {
      if (args[0] === 'focus') listening.add(args[1])
      return realAdd.apply(this, args)
    } as Window['addEventListener']
    window.removeEventListener = function (
      this: Window,
      ...args: Parameters<Window['removeEventListener']>
    ) {
      if (args[0] === 'focus') listening.delete(args[1])
      return realRemove.apply(this, args)
    } as Window['removeEventListener']
    try {
      preferences = reported('catppuccin', 'dark')
      servePreferences()
      const queryClient = renderFollowing()
      await settled(queryClient)
      expect(listening.size).toBe(1)

      cleanup()
      expect(listening.size).toBe(0)
    } finally {
      window.addEventListener = realAdd
      window.removeEventListener = realRemove
    }
  })
})
