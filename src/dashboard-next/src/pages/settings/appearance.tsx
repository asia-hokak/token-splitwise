import type { ParentProps } from 'solid-js'
import { type Mode, modes, themeOptions, useTheme } from '@/theme/theme'
import { Select } from '@/vendor/opencode-ui/src/forms/select/select'
import { Switch } from '@/vendor/opencode-ui/src/forms/switch/switch'

const modeLabels: Record<Mode, string> = {
  light: 'Light',
  dark: 'Dark',
  system: 'System',
}
const groupLabels = {
  mono: 'Default',
  terminal: 'OpenCode terminal',
  desktop: 'OpenCode desktop',
}

function Row(props: ParentProps<{ label: string }>) {
  return (
    <div class='flex flex-wrap items-center justify-between gap-3 border-b border-v2-border-border-muted py-3'>
      <span class='text-[13px] font-medium text-v2-text-text-base'>
        {props.label}
      </span>
      {props.children}
    </div>
  )
}

export function Appearance() {
  const theme = useTheme()

  return (
    <div class='flex max-w-xl flex-col'>
      <Row label='Mode'>
        <Select
          aria-label='Mode'
          options={[...modes]}
          current={theme.mode()}
          label={(mode) => modeLabels[mode]}
          onSelect={(mode) => mode && theme.setMode(mode)}
        />
      </Row>
      <Row label='Theme'>
        <Select
          aria-label='Theme'
          options={themeOptions}
          current={themeOptions.find((option) => option.id === theme.palette())}
          value={(option) => option.id}
          label={(option) => option.label}
          groupBy={(option) => groupLabels[option.group]}
          onSelect={(option) => option && theme.setPalette(option.id)}
        />
      </Row>
      <Row label='Match OpenCode'>
        <Switch
          hideLabel
          checked={theme.matchOpenCode()}
          onChange={(on: boolean) => theme.setMatchOpenCode(on)}
        >
          Match OpenCode
        </Switch>
      </Row>
    </div>
  )
}
