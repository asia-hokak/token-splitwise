import { For, type ParentProps, createUniqueId } from 'solid-js'
import {
  type Mode,
  type OpenCodeTheme,
  modes,
  themeOptions,
  useTheme,
} from '@/theme/theme'
import { Checkbox } from '@/vendor/opencode-ui/src/forms/checkbox/checkbox'
import {
  RadioGroup,
  RadioItem,
} from '@/vendor/opencode-ui/src/forms/radio/radio'
import { Select } from '@/vendor/opencode-ui/src/forms/select/select'
import { Card } from './parts'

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

function following({ palette, mode, themeAvailable }: OpenCodeTheme) {
  if (palette === null && mode === null)
    return 'Waiting for OpenCode to report a theme'
  if (!themeAvailable)
    return mode
      ? `Following OpenCode's mode: ${mode} (theme not available here)`
      : "OpenCode's theme is not available here"
  const name = themeOptions.find((option) => option.id === palette)?.label
  return `Following OpenCode: ${[name, mode].filter(Boolean).join(', ')}`
}

function Row(
  props: ParentProps<{ id: string; label: string; description: string }>
) {
  return (
    <div class='flex flex-wrap items-center justify-between gap-x-6 gap-y-3 py-3 first:pt-0'>
      <div class='flex min-w-0 flex-1 basis-56 flex-col gap-1'>
        <span
          id={`${props.id}-label`}
          class='text-[13px] font-medium text-v2-text-text-base'
        >
          {props.label}
        </span>
        <span
          id={`${props.id}-description`}
          class='text-[12px] text-v2-text-text-muted'
        >
          {props.description}
        </span>
      </div>
      {props.children}
    </div>
  )
}

export function Appearance() {
  const theme = useTheme()
  const modeId = createUniqueId()
  const themeId = createUniqueId()

  return (
    <Card title='Appearance'>
      <div class='flex flex-col divide-y divide-v2-border-border-muted'>
        <Row id={modeId} label='Mode' description='System follows your device.'>
          <RadioGroup
            aria-labelledby={`${modeId}-label`}
            aria-describedby={`${modeId}-description`}
            orientation='horizontal'
            class='[&>[data-slot=radio-v2-items]]:flex-row!'
            value={theme.mode()}
            onChange={(value) => {
              const mode = modes.find((mode) => mode === value)
              if (mode) theme.setMode(mode)
            }}
          >
            <For each={modes}>
              {(mode) => <RadioItem value={mode} label={modeLabels[mode]} />}
            </For>
          </RadioGroup>
        </Row>
        <Row
          id={themeId}
          label='Theme'
          description='Colours for the whole dashboard.'
        >
          <Select
            // The trigger takes no aria-describedby, so the description joins
            // its name.
            aria-labelledby={`${themeId}-label ${themeId}-description`}
            options={themeOptions}
            current={themeOptions.find(
              (option) => option.id === theme.palette()
            )}
            value={(option) => option.id}
            label={(option) => option.label}
            groupBy={(option) => groupLabels[option.group]}
            onSelect={(option) => option && theme.setPalette(option.id)}
          />
        </Row>
        <div class='pt-3'>
          <Checkbox
            appearance='compact'
            checked={theme.matchOpenCode()}
            onChange={(on: boolean) => theme.setMatchOpenCode(on)}
            description={
              theme.matchOpenCode()
                ? following(theme.openCode())
                : 'Use the theme and mode your OpenCode reports.'
            }
          >
            Match OpenCode
          </Checkbox>
        </div>
      </div>
    </Card>
  )
}
