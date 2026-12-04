import { mockFetch, serveRoutes } from '@/test/fetch-mock'
import { renderApp, testUser } from '@/test/render-app'
import {
  QueryClient,
  QueryClientProvider,
  focusManager,
} from '@tanstack/react-query'
import { act, render, screen, waitFor } from '@testing-library/react'
import type { components } from '@token-splitwise/sdk'
import { afterEach, describe, expect, test } from 'bun:test'
import { Toaster } from '@/components/ui/sonner'
import {
  OPENCODE_MODE_STORAGE_KEY,
  OPENCODE_PALETTE_STORAGE_KEY,
  PALETTE_STORAGE_KEY,
  THEME_STORAGE_KEY,
  ThemeProvider,
} from '@/components/theme-provider'
import { ThemeSwitch } from '@/components/theme-switch'
import { preferencesQueryOptions, useOpenCodeTheme } from './use-opencode-theme'

type Preferences = components['schemas']['Preferences']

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
