import { useEffect, useId, useState } from 'react'
import { useNavigate } from '@tanstack/react-router'
import { Check, Search } from 'lucide-react'
import type { ShortcutId } from '@/lib/shortcuts'
import { useReturnFocus } from '@/hooks/use-return-focus'
import { useShortcut } from '@/hooks/use-shortcut'
import { Button } from '@/components/ui/button'
import { Dialog, DialogContent, DialogTitle } from '@/components/ui/dialog'
import { useSidebar } from '@/components/ui/sidebar'
import type { SettingsTab } from '@/features/settings/search'
import { Keybind } from './keybind'
import { navGroups } from './layout/data/sidebar-data'
import { type Theme, palettes, useTheme } from './theme-provider'

const groups = { go: 'Go to', actions: 'Actions', theme: 'Theme' } as const

type Item = {
  id: string
  group: keyof typeof groups
  label: string
  shortcut?: ShortcutId
  current?: boolean
  run: () => void
}

const settingsSections: { tab: SettingsTab; label: string }[] = [
  { tab: 'profile', label: 'Profile' },
  { tab: 'api-keys', label: 'API keys' },
  { tab: 'friends', label: 'Friends' },
  { tab: 'groups', label: 'Groups' },
]

const modes: { value: Theme; label: string }[] = [
  { value: 'light', label: 'Light mode' },
  { value: 'dark', label: 'Dark mode' },
  { value: 'system', label: 'System mode' },
]

function usePaletteItems(): Item[] {
  const navigate = useNavigate()
  const { theme, setTheme, palette, setPalette } = useTheme()
  const { toggleSidebar } = useSidebar()

  return [
    ...navGroups
      .flatMap((group) => group.items)
      .map((page): Item => ({
        id: `go-${page.url}`,
        group: 'go',
        label: page.title,
        shortcut: page.url === '/settings' ? 'settings' : undefined,
        run: () => void navigate({ to: page.url }),
      })),
    ...settingsSections.map(({ tab, label }): Item => ({
      id: `go-settings-${tab}`,
      group: 'go',
      label: `Settings › ${label}`,
      run: () => void navigate({ to: '/settings', search: { tab } }),
    })),
    {
      id: 'toggle-sidebar',
      group: 'actions',
      label: 'Toggle sidebar',
      shortcut: 'sidebar',
      run: toggleSidebar,
    },
    ...modes.map((mode): Item => ({
      id: `mode-${mode.value}`,
      group: 'theme',
      label: mode.label,
      current: theme === mode.value,
      run: () => setTheme(mode.value),
    })),
    ...palettes.map((p): Item => ({
      id: `palette-${p.value}`,
      group: 'theme',
      label: p.label,
      current: palette === p.value,
      run: () => setPalette(p.value),
    })),
  ]
}

function PaletteList({ onDone }: { onDone: () => void }) {
  const items = usePaletteItems()
  const [query, setQuery] = useState('')
  const [active, setActive] = useState(0)
  const listId = useId()
  const needle = query.trim().toLowerCase()
  const shown = items.filter((item) =>
    `${groups[item.group]} ${item.label}`.toLowerCase().includes(needle)
  )
  const activeItem = shown.at(active)
  const optionId = (item: Item) => `${listId}-${item.id}`
  const activeId = activeItem && optionId(activeItem)

  useEffect(() => {
    if (activeId)
      document.getElementById(activeId)?.scrollIntoView?.({ block: 'nearest' })
  }, [activeId])

  const choose = (item: Item) => {
    onDone()
    item.run()
  }

  const onKeyDown = (event: React.KeyboardEvent<HTMLInputElement>) => {
    if (event.nativeEvent.isComposing) return
    if (event.key === 'ArrowDown' || event.key === 'ArrowUp') {
      event.preventDefault()
      const step = event.key === 'ArrowDown' ? 1 : -1
      if (shown.length) setActive((active + step + shown.length) % shown.length)
    } else if (event.key === 'Enter' && activeItem) {
      event.preventDefault()
      choose(activeItem)
    }
  }

  return (
    <>
      <div className='flex items-center gap-2 border-b ps-4 pe-12'>
        <Search aria-hidden className='size-4 shrink-0 text-muted-foreground' />
        <input
          role='combobox'
          aria-label='Search commands'
          aria-expanded
          aria-controls={listId}
          aria-autocomplete='list'
          aria-activedescendant={activeId}
          value={query}
          onChange={(event) => {
            setQuery(event.target.value)
            setActive(0)
          }}
          onKeyDown={onKeyDown}
          placeholder='Search pages, actions and themes'
          className='h-12 w-full min-w-0 bg-transparent text-sm outline-none placeholder:text-muted-foreground'
        />
      </div>
      <div
        id={listId}
        role='listbox'
        aria-label='Commands'
        className='max-h-80 overflow-y-auto p-2 empty:hidden'
      >
        {Object.entries(groups).map(([group, title]) => {
          const members = shown.filter((item) => item.group === group)
          if (members.length === 0) return null
          return (
            <div
              key={group}
              role='group'
              aria-labelledby={`${listId}-${group}`}
              className='pb-1'
            >
              <div
                id={`${listId}-${group}`}
                className='px-2 py-1.5 text-xs font-medium text-muted-foreground'
              >
                {title}
              </div>
              {members.map((item) => (
                <div
                  key={item.id}
                  id={optionId(item)}
                  role='option'
                  aria-selected={item === activeItem}
                  onClick={() => choose(item)}
                  onMouseMove={() => setActive(shown.indexOf(item))}
                  className='flex h-8 cursor-default items-center gap-2 rounded-md px-2 text-sm aria-selected:bg-accent aria-selected:text-accent-foreground'
                >
                  <span className='min-w-0 flex-1 truncate'>{item.label}</span>
                  {item.current && (
                    <>
                      <Check aria-hidden className='size-4 shrink-0' />
                      <span className='sr-only'>(current)</span>
                    </>
                  )}
                  {item.shortcut && <Keybind shortcut={item.shortcut} />}
                </div>
              ))}
            </div>
          )
        })}
      </div>
      {shown.length === 0 && (
        <p
          role='status'
          className='px-4 py-6 text-center text-sm text-muted-foreground'
        >
          No results
        </p>
      )}
    </>
  )
}

export function CommandPalette() {
  const [open, setOpen] = useState(false)
  const returnFocus = useReturnFocus()
  useShortcut('palette', () => setOpen(true))

  return (
    <>
      <Button
        variant='outline'
        size='sm'
        aria-haspopup='dialog'
        onClick={() => setOpen(true)}
        className='text-muted-foreground'
      >
        <Search aria-hidden />
        <span className='max-sm:sr-only'>Search</span>
        <Keybind shortcut='palette' className='max-sm:hidden' />
      </Button>
      <Dialog open={open} onOpenChange={setOpen}>
        <DialogContent
          {...returnFocus}
          aria-describedby={undefined}
          className='mt-16 sm:mt-24'
          bodyClassName='gap-0 p-0'
        >
          <DialogTitle className='sr-only'>Command palette</DialogTitle>
          <PaletteList onDone={() => setOpen(false)} />
        </DialogContent>
      </Dialog>
    </>
  )
}
