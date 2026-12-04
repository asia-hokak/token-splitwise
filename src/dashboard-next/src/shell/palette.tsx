import { Show, createSignal, onCleanup, onMount } from 'solid-js'
import { Icon } from '@opencode/ui/icon'
import { useNavigate } from '@solidjs/router'
import { type ShortcutId, shortcutKeys } from '@/lib/shortcuts'
import { type Mode, themeOptions, useTheme } from '@/theme/theme'
import { useDialog } from '@/vendor/opencode-ui/src/context/dialog'
import { Keybind } from '@/vendor/opencode-ui/src/data-display/keybind/keybind'
import {
  SearchHighlight,
  SearchList,
} from '@/vendor/opencode-ui/src/forms/search-list/search-list'
import { TextInput } from '@/vendor/opencode-ui/src/forms/text-input/text-input'
import {
  Dialog,
  DialogBody,
  DialogTitle,
} from '@/vendor/opencode-ui/src/overlays/dialog/dialog'
import { navItems } from './nav'
import { useShortcut } from './use-shortcut'

type Command = {
  id: string
  title: string
  section: string
  // What the filter matches besides the title, e.g. "Theme" for every theme.
  group: string
  shortcut?: ShortcutId
  current?: () => boolean
  run: () => void
}

// The same tabs as pages/settings, which is lazy-loaded and so not imported.
const settingsTabs = [
  { tab: 'profile', label: 'Profile' },
  { tab: 'api-keys', label: 'API keys' },
  { tab: 'friends', label: 'Friends' },
  { tab: 'groups', label: 'Groups' },
  { tab: 'appearance', label: 'Appearance' },
] as const

const modes: { value: Mode; label: string }[] = [
  { value: 'light', label: 'Light mode' },
  { value: 'dark', label: 'Dark mode' },
  { value: 'system', label: 'System mode' },
]

const themeSections = {
  mono: 'Theme',
  terminal: 'OpenCode terminal',
  desktop: 'OpenCode desktop',
} as const

// Sonner keeps toasts above everything; while the palette is open they sit
// under it instead, so a toast never covers it.
const TOASTS_UNDER_DIALOGS = '[&_.toast-v2-region]:z-40!'

function Shortcut(props: { id: ShortcutId; class?: string }) {
  const keys = shortcutKeys(props.id)
  return (
    <>
      <Keybind
        aria-hidden='true'
        variant='ghost'
        keys={keys.shown}
        class={props.class}
      />
      <span class='sr-only'>{keys.spoken}</span>
    </>
  )
}

function Palette(props: { commands: Command[]; onClose: () => void }) {
  const [query, setQuery] = createSignal('')
  const matches = () => {
    const words = query().toLowerCase().trim()
    return props.commands.filter((command) =>
      `${command.group} ${command.title}`.toLowerCase().includes(words)
    )
  }

  onMount(() => document.documentElement.classList.add(TOASTS_UNDER_DIALOGS))
  onCleanup(() =>
    document.documentElement.classList.remove(TOASTS_UNDER_DIALOGS)
  )

  return (
    <Dialog size='large' fit>
      <div class='sr-only'>
        <DialogTitle>Command palette</DialogTitle>
      </div>
      <DialogBody>
        <SearchList
          query={query()}
          onQuery={setQuery}
          placeholder='Search pages, actions and themes'
          label='Commands'
          field={(field) => (
            <div data-slot='search-list-search'>
              <TextInput
                {...field}
                value={query()}
                autofocus
                autocomplete='off'
                autocorrect='off'
                autocapitalize='off'
                spellcheck={false}
                appearance='large'
                placeholder='Search pages, actions and themes'
                aria-label='Search commands'
                leadingIcon={<Icon name='magnifying-glass' />}
                // The search list's own field shows focus by a faint fill
                // only; this ring is the visible focus indicator.
                class='focus-within:outline-2! focus-within:outline-offset-0! focus-within:outline-v2-border-border-focus! focus-within:outline-solid!'
              />
            </div>
          )}
          items={matches()}
          key={(command) => command.id}
          section={(command) => command.section}
          header={(command) => (
            <span class='px-3 text-[12px] text-v2-text-text-muted'>
              {command.section}
            </span>
          )}
          empty={
            <p
              role='status'
              class='px-3 py-6 text-center text-[13px] text-v2-text-text-muted'
            >
              No results
            </p>
          }
          onSelect={(command) => {
            props.onClose()
            command.run()
          }}
          onClose={props.onClose}
        >
          {(command, row) => (
            <button
              type='button'
              tabIndex={-1}
              class='flex w-full items-center gap-2 px-3 py-2 text-start text-[13px] text-v2-text-text-base'
              {...row}
            >
              <span class='min-w-0 flex-1 truncate'>
                <SearchHighlight text={command().title} />
              </span>
              <Show when={command().current?.()}>
                <Icon name='check' aria-hidden='true' />
                <span class='sr-only'>(current)</span>
              </Show>
              <Show when={command().shortcut}>
                {(id) => <Shortcut id={id()} />}
              </Show>
            </button>
          )}
        </SearchList>
      </DialogBody>
    </Dialog>
  )
}

// toggleSidebar comes from the shell, which owns the sidebar.
export function usePalette(actions: { toggleSidebar?: () => void } = {}) {
  const dialog = useDialog()
  const navigate = useNavigate()
  const theme = useTheme()
  const commands: Command[] = [
    ...navItems.map((item) => ({
      id: `go:${item.href}`,
      title: item.title,
      section: 'Go to',
      group: 'Go to',
      shortcut: item.href === '/settings' ? ('settings' as const) : undefined,
      run: () => navigate(item.href),
    })),
    ...settingsTabs.map(({ tab, label }) => ({
      id: `go:/settings?tab=${tab}`,
      title: `Settings › ${label}`,
      section: 'Go to',
      group: 'Go to',
      run: () => navigate(`/settings?tab=${tab}`),
    })),
    ...(actions.toggleSidebar
      ? [
          {
            id: 'toggle-sidebar',
            title: 'Toggle sidebar',
            section: 'Actions',
            group: 'Actions',
            shortcut: 'sidebar' as const,
            run: actions.toggleSidebar,
          },
        ]
      : []),
    ...modes.map((mode) => ({
      id: `mode:${mode.value}`,
      title: mode.label,
      section: 'Theme',
      group: 'Theme',
      current: () => theme.mode() === mode.value,
      run: () => theme.setMode(mode.value),
    })),
    ...themeOptions.map((option) => ({
      id: `theme:${option.id}`,
      title: option.label,
      section: themeSections[option.group],
      group: `Theme ${themeSections[option.group]}`,
      current: () => theme.palette() === option.id,
      run: () => theme.setPalette(option.id),
    })),
  ]
  const open = () => {
    // Opening over another dialog would replace it and lose its state.
    if (dialog.active) return
    void dialog.show(() => (
      <Palette commands={commands} onClose={() => dialog.close()} />
    ))
  }
  useShortcut('palette', open)
  return open
}

// Painted as OpenCode's text field (text-input.css), so it shows on bg-deep in
// both modes.
export function PaletteButton(props: {
  onOpen: () => void
  keys: string[]
  spoken: string
}) {
  return (
    <button
      type='button'
      aria-label='Search'
      aria-haspopup='dialog'
      aria-keyshortcuts={props.spoken
        .replace('Command', 'Meta')
        .replace(' ', '+')}
      onClick={props.onOpen}
      class='flex h-8 items-center gap-2 rounded-[6px] bg-v2-background-bg-base px-3 text-[13px] text-v2-text-text-muted shadow-[var(--v2-elevation-input)] hover:shadow-[inset_0_0_0_100vmax_var(--v2-overlay-simple-overlay-hover),var(--v2-elevation-input)] sm:w-full sm:max-w-80'
    >
      <Icon name='magnifying-glass' />
      <span class='flex-1 text-start max-sm:sr-only'>Search</span>
      <Keybind
        aria-hidden='true'
        variant='ghost'
        keys={props.keys}
        class='max-sm:hidden'
      />
    </button>
  )
}
