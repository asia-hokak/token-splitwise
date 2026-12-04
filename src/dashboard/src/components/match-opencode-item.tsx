import { useId } from 'react'
import { DropdownMenuCheckboxItem } from '@/components/ui/dropdown-menu'
import {
  type OpenCodeTheme,
  palettes,
  useTheme,
} from '@/components/theme-provider'

function following({ palette, mode, themeAvailable }: OpenCodeTheme) {
  if (palette === null && mode === null)
    return 'Waiting for OpenCode to report a theme'
  if (!themeAvailable)
    return mode
      ? `Following OpenCode's mode: ${mode} (theme not available here)`
      : "OpenCode's theme is not available here"
  const name = palettes.find((p) => p.value === palette)?.label
  return `Following OpenCode: ${[name, mode].filter(Boolean).join(', ')}`
}

export function MatchOpenCodeItem() {
  const { matchOpenCode, setMatchOpenCode, openCode } = useTheme()
  const statusId = useId()

  return (
    <>
      <DropdownMenuCheckboxItem
        checked={matchOpenCode}
        aria-describedby={matchOpenCode ? statusId : undefined}
        onCheckedChange={setMatchOpenCode}
      >
        Match OpenCode
      </DropdownMenuCheckboxItem>
      {/* Sized by the items, so a long status wraps instead of widening the
          menu past a phone's edge. */}
      {matchOpenCode && (
        <p
          id={statusId}
          className='w-0 min-w-full ps-8 pe-2 pb-1.5 text-xs text-muted-foreground'
        >
          {following(openCode)}
        </p>
      )}
    </>
  )
}
