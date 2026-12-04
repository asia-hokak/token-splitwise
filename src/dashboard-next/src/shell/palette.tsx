import { createSignal } from 'solid-js'
import { Icon } from '@opencode/ui/icon'
import { useNavigate } from '@solidjs/router'
import { useDialog } from '@/vendor/opencode-ui/src/context/dialog'
import { Keybind } from '@/vendor/opencode-ui/src/data-display/keybind/keybind'
import {
  SearchHighlight,
  SearchList,
} from '@/vendor/opencode-ui/src/forms/search-list/search-list'
import {
  Dialog,
  DialogBody,
  DialogTitle,
} from '@/vendor/opencode-ui/src/overlays/dialog/dialog'
import { navItems } from './nav'
import { useShortcut } from './use-shortcut'

type Command = { id: string; title: string; section: string; run: () => void }

// The command palette: pages for now. The palette Subagent adds commands.
function Palette(props: { commands: Command[]; onClose: () => void }) {
  const [query, setQuery] = createSignal('')
  const matches = () => {
    const words = query().toLowerCase().trim()
    return props.commands.filter((command) =>
      command.title.toLowerCase().includes(words)
    )
  }

  return (
    <Dialog size='large' fit>
      <div class='sr-only'>
        <DialogTitle>Command palette</DialogTitle>
      </div>
      <DialogBody>
        <SearchList
          query={query()}
          onQuery={setQuery}
          placeholder='Search pages and commands'
          items={matches()}
          key={(command) => command.id}
          section={(command) => command.section}
          header={(command) => (
            <span class='px-3 text-[12px] text-v2-text-text-muted'>
              {command.section}
            </span>
          )}
          empty='No matches.'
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
              <SearchHighlight text={command().title} />
            </button>
          )}
        </SearchList>
      </DialogBody>
    </Dialog>
  )
}

export function usePalette() {
  const dialog = useDialog()
  const navigate = useNavigate()
  const commands = navItems.map((item) => ({
    id: `go:${item.href}`,
    title: item.title,
    section: 'Go to',
    run: () => navigate(item.href),
  }))
  const open = () =>
    void dialog.show(() => (
      <Palette commands={commands} onClose={() => dialog.close()} />
    ))
  useShortcut('palette', open)
  return open
}

export function PaletteButton(props: {
  onOpen: () => void
  keys: string[]
  spoken: string
}) {
  return (
    <button
      type='button'
      aria-label='Search'
      aria-keyshortcuts={props.spoken
        .replace('Command', 'Meta')
        .replace(' ', '+')}
      onClick={props.onOpen}
      class='flex h-8 w-full max-w-80 items-center gap-2 rounded-[6px] bg-v2-background-bg-layer-01 px-3 text-[13px] text-v2-text-text-muted hover:bg-v2-background-bg-layer-02'
    >
      <Icon name='magnifying-glass' />
      <span class='flex-1 text-start'>Search</span>
      <Keybind aria-hidden='true' variant='ghost' keys={props.keys} />
    </button>
  )
}
