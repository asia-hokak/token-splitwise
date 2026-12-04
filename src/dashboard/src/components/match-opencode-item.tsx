import { useId } from 'react'
import { DropdownMenuCheckboxItem } from '@/components/ui/dropdown-menu'
import {
  type OpenCodeTheme,
  palettes,
  useTheme,
} from '@/components/theme-provider'

function following({ palette, mode }: OpenCodeTheme) {
  const parts = [palettes.find((p) => p.value === palette)?.label, mode]
  const reported = parts.filter(Boolean)
  return reported.length
    ? `Following OpenCode: ${reported.join(', ')}`
    : 'Waiting for OpenCode to report a theme'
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
      {matchOpenCode && (
        <p
          id={statusId}
          className='ps-8 pe-2 pb-1.5 text-xs text-muted-foreground'
        >
          {following(openCode)}
        </p>
      )}
    </>
  )
}
