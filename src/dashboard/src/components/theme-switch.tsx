import { useId } from 'react'
import { Moon, Sun } from 'lucide-react'
import { Button } from '@/components/ui/button'
import {
  DropdownMenu,
  DropdownMenuCheckboxItem,
  DropdownMenuContent,
  DropdownMenuLabel,
  DropdownMenuSeparator,
  DropdownMenuTrigger,
} from '@/components/ui/dropdown-menu'
import { MatchOpenCodeItem } from '@/components/match-opencode-item'
import { type Theme, palettes, useTheme } from '@/components/theme-provider'

const modes: { value: Theme; label: string }[] = [
  { value: 'light', label: 'Light' },
  { value: 'dark', label: 'Dark' },
  { value: 'system', label: 'System' },
]

// ui/dropdown-menu vendors no radio item, so each choice is a checkbox item
// given the radio role: one per group is on.
export function ThemeSwitch({ className }: { className?: string }) {
  const { theme, resolvedTheme, setTheme, palette, setPalette } = useTheme()
  const modeId = useId()
  const paletteId = useId()

  return (
    <DropdownMenu modal={false}>
      <DropdownMenuTrigger asChild>
        <Button
          variant='ghost'
          size='icon'
          className={className}
          aria-label='Change theme'
        >
          {resolvedTheme === 'dark' ? <Moon /> : <Sun />}
        </Button>
      </DropdownMenuTrigger>
      <DropdownMenuContent align='end'>
        <MatchOpenCodeItem />
        <DropdownMenuSeparator />
        <div role='group' aria-labelledby={modeId}>
          <DropdownMenuLabel id={modeId}>Mode</DropdownMenuLabel>
          {modes.map((mode) => (
            <DropdownMenuCheckboxItem
              key={mode.value}
              role='menuitemradio'
              checked={theme === mode.value}
              onSelect={() => setTheme(mode.value)}
            >
              {mode.label}
            </DropdownMenuCheckboxItem>
          ))}
        </div>
        <DropdownMenuSeparator />
        <div role='group' aria-labelledby={paletteId}>
          <DropdownMenuLabel id={paletteId}>Palette</DropdownMenuLabel>
          {/* 37 entries scroll on their own so Mode stays in view. */}
          <div className='max-h-64 overflow-y-auto'>
            {palettes.map((p) => (
              <DropdownMenuCheckboxItem
                key={p.value}
                role='menuitemradio'
                checked={palette === p.value}
                onSelect={() => setPalette(p.value)}
              >
                {p.label}
              </DropdownMenuCheckboxItem>
            ))}
          </div>
        </div>
      </DropdownMenuContent>
    </DropdownMenu>
  )
}
