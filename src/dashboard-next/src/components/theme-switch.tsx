import { For } from 'solid-js'
import { Icon } from '@opencode/ui/icon'
import { IconButton } from '@opencode/ui/icon-button'
import { type Mode, modes, themeOptions, useTheme } from '@/theme/theme'
import { Menu } from '@/vendor/opencode-ui/src/navigation/menu/menu'

const modeLabels: Record<Mode, string> = {
  light: 'Light',
  dark: 'Dark',
  system: 'System',
}
const groups = [
  { group: 'mono', label: 'Default' },
  { group: 'terminal', label: 'OpenCode terminal' },
  { group: 'desktop', label: 'OpenCode desktop' },
] as const

export function ThemeSwitch(props: { class?: string }) {
  const theme = useTheme()

  return (
    <Menu modal={false}>
      <Menu.Trigger
        as={IconButton}
        class={props.class}
        variant='ghost'
        aria-label='Change theme'
        icon={<Icon name='appearance' />}
      />
      <Menu.Portal>
        <Menu.Content class='max-h-[min(480px,80vh)] overflow-y-auto'>
          <Menu.Group>
            <Menu.GroupLabel>Mode</Menu.GroupLabel>
            <Menu.RadioGroup
              value={theme.mode()}
              onChange={(value) => theme.setMode(value as Mode)}
            >
              <For each={modes}>
                {(mode) => (
                  <Menu.RadioItem value={mode}>
                    {modeLabels[mode]}
                  </Menu.RadioItem>
                )}
              </For>
            </Menu.RadioGroup>
          </Menu.Group>
          <Menu.RadioGroup
            value={theme.palette()}
            onChange={(value) => theme.setPalette(value)}
          >
            <For each={groups}>
              {({ group, label }) => (
                <>
                  <Menu.Separator />
                  <Menu.Group>
                    <Menu.GroupLabel>{label}</Menu.GroupLabel>
                    <For
                      each={themeOptions.filter(
                        (option) => option.group === group
                      )}
                    >
                      {(option) => (
                        <Menu.RadioItem value={option.id}>
                          {option.label}
                        </Menu.RadioItem>
                      )}
                    </For>
                  </Menu.Group>
                </>
              )}
            </For>
          </Menu.RadioGroup>
        </Menu.Content>
      </Menu.Portal>
    </Menu>
  )
}
