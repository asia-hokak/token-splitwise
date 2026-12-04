import {
  ErrorBoundary,
  For,
  type ParentProps,
  Show,
  createEffect,
  createSignal,
  on,
  onCleanup,
} from 'solid-js'
import { Icon } from '@opencode/ui/icon'
import { IconButton } from '@opencode/ui/icon-button'
import { A, useLocation, useNavigate } from '@solidjs/router'
import { useEventStream } from '@/hooks/use-event-stream'
import { shortcutKeys } from '@/lib/shortcuts'
import { AccountMenu } from './account'
import { navItems } from './nav'
import { useOpenCodeTheme } from './opencode-theme'
import { ShellPageError } from './page-error'
import { PaletteButton, usePalette } from './palette'
import { useSessionExpiryRedirect } from './session-expiry'
import { useShortcut } from './use-shortcut'

const SIDEBAR_KEY = 'token-splitwise-sidebar-open'
const NARROW = '(max-width: 767px)'

function readSidebarOpen() {
  try {
    return localStorage.getItem(SIDEBAR_KEY) !== 'false'
  } catch {
    return true
  }
}

// The frame paints bg-deep, as OpenCode's shell does; the page sits on the
// bg-base panel OpenCode uses for content. Below 768px the sidebar overlays
// the page and closes on navigation.
export function AppShell(props: ParentProps) {
  useSessionExpiryRedirect()
  useEventStream()
  useOpenCodeTheme()
  const navigate = useNavigate()
  const location = useLocation()
  const openPalette = usePalette({ toggleSidebar: () => toggle() })
  const media = window.matchMedia(NARROW)
  const [narrow, setNarrow] = createSignal(media.matches)
  const onMedia = () => setNarrow(media.matches)
  media.addEventListener('change', onMedia)
  onCleanup(() => media.removeEventListener('change', onMedia))
  const [stored, setStored] = createSignal(readSidebarOpen())
  const [overlay, setOverlay] = createSignal(false)
  const open = () => (narrow() ? overlay() : stored())
  const toggle = () => {
    if (narrow()) return setOverlay(!overlay())
    const next = !stored()
    setStored(next)
    try {
      localStorage.setItem(SIDEBAR_KEY, String(next))
    } catch {
      // Blocked storage: the choice lasts this page view.
    }
  }
  createEffect(
    on(
      () => location.pathname,
      () => setOverlay(false)
    )
  )
  useShortcut('sidebar', toggle)
  useShortcut('settings', () => navigate('/settings'))
  const palette = shortcutKeys('palette')

  return (
    <div class='flex h-dvh min-h-0 bg-v2-background-bg-deep'>
      {/* The router turns a same-page link into a scroll only, so focus
          #content here; preventDefault makes the router skip the click. */}
      <a
        href='#content'
        class='sr-only z-50 rounded-[6px] bg-v2-background-bg-base p-2 focus:not-sr-only focus:absolute focus:start-2 focus:top-2'
        on:click={(event) => {
          event.preventDefault()
          document.getElementById('content')?.focus()
        }}
      >
        Skip to main content
      </a>
      <Show when={open()}>
        <Show when={narrow()}>
          <div
            aria-hidden='true'
            class='fixed inset-0 z-20 bg-v2-overlay-simple-overlay-pressed'
            onClick={() => setOverlay(false)}
          />
        </Show>
        <nav
          id='sidebar'
          aria-label='Main'
          class='flex w-60 shrink-0 flex-col gap-1 bg-v2-background-bg-deep p-2'
          classList={{
            'fixed inset-y-0 start-0 z-30 shadow-[var(--v2-elevation-floating)]':
              narrow(),
          }}
        >
          <p class='px-2 py-2 text-[14px] font-medium text-v2-text-text-base'>
            Token Splitwise
          </p>
          <For each={navItems}>
            {(item) => (
              <A
                href={item.href}
                class='flex h-8 items-center gap-2 rounded-[6px] px-2 text-[13px] font-medium text-v2-text-text-base hover:bg-v2-overlay-simple-overlay-hover'
                activeClass='bg-v2-overlay-simple-overlay-pressed'
              >
                <Icon name={item.icon} class='text-v2-icon-icon-muted' />
                {item.title}
              </A>
            )}
          </For>
          <div class='mt-auto'>
            <AccountMenu />
          </div>
        </nav>
      </Show>
      <div class='flex min-h-0 min-w-0 flex-1 flex-col p-2'>
        <header class='flex h-10 shrink-0 items-center gap-2 pb-2'>
          <IconButton
            variant='ghost'
            icon={<Icon name='sidebar' />}
            aria-label={open() ? 'Hide sidebar' : 'Show sidebar'}
            aria-expanded={open()}
            aria-controls='sidebar'
            onClick={toggle}
          />
          <PaletteButton
            onOpen={openPalette}
            keys={palette.shown}
            spoken={palette.spoken}
          />
        </header>
        <main
          id='content'
          tabIndex={-1}
          class='min-h-0 flex-1 overflow-auto rounded-[10px] bg-v2-background-bg-base p-6 shadow-[var(--v2-elevation-raised)] max-sm:p-4'
        >
          <ErrorBoundary fallback={ShellPageError}>
            {props.children}
          </ErrorBoundary>
        </main>
      </div>
    </div>
  )
}
