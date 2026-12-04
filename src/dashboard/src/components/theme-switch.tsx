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
import { type Theme, palettes, useTheme } from '@/components/theme-provider'

const modes: { value: Theme; label: string }[] = [
  { value: 'light', label: 'Light' },
  { value: 'dark', label: 'Dark' },
  { value: 'system', label: 'System' },
]

// ui/dropdown-menu vendors no radio item, so each choice is a checkbox item
// given the radio role: one per group is on.
export function ThemeSwitch({ className }: { className?: string }) {
  const { theme, resolvedTheme, setTheme, palette, setPalette, forcedDark } =
    useTheme()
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
        <div role='group' aria-labelledby={modeId}>
          <DropdownMenuLabel id={modeId}>
            {forcedDark ? 'Mode (dark only for this palette)' : 'Mode'}
          </DropdownMenuLabel>
          {modes.map((mode) => (
            <DropdownMenuCheckboxItem
              key={mode.value}
              role='menuitemradio'
              checked={theme === mode.value}
              disabled={forcedDark}
              onSelect={() => setTheme(mode.value)}
            >
              {mode.label}
            </DropdownMenuCheckboxItem>
          ))}
        </div>
        <DropdownMenuSeparator />
        <div role='group' aria-labelledby={paletteId}>
          <DropdownMenuLabel id={paletteId}>Palette</DropdownMenuLabel>
          {palettes.map((p) => (
            <DropdownMenuCheckboxItem
              key={p.value}
              role='menuitemradio'
              checked={palette === p.value}
              onSelect={() => setPalette(p.value)}
            >
              {p.label}
              {p.darkOnly && (
                <span className='ms-auto ps-4 text-xs text-muted-foreground'>
                  Dark only
                </span>
              )}
            </DropdownMenuCheckboxItem>
          ))}
        </div>
      </DropdownMenuContent>
    </DropdownMenu>
  )
}
