import { useId } from 'react'
import { Card, CardContent, CardHeader, CardTitle } from '@/components/ui/card'
import { NativeSelect } from '@/components/ui/native-select'
import {
  type OpenCodeTheme,
  type Theme,
  palettes,
  useTheme,
} from '@/components/theme-provider'

const modes: { value: Theme; label: string }[] = [
  { value: 'light', label: 'Light' },
  { value: 'dark', label: 'Dark' },
  { value: 'system', label: 'System' },
]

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

function Row({
  label,
  description,
  children,
}: {
  label: React.ReactNode
  description: React.ReactNode
  children: React.ReactNode
}) {
  return (
    <div className='flex flex-wrap items-center justify-between gap-x-6 gap-y-3 py-4 first:pt-0 last:pb-0'>
      <div className='flex min-w-0 flex-1 basis-56 flex-col gap-1'>
        {label}
        {description}
      </div>
      {children}
    </div>
  )
}

export function AppearanceSection() {
  const {
    theme,
    setTheme,
    palette,
    setPalette,
    matchOpenCode,
    setMatchOpenCode,
    openCode,
  } = useTheme()
  const modeId = useId()
  const paletteId = useId()
  const matchId = useId()
  const matchDescriptionId = useId()

  return (
    <Card>
      <CardHeader>
        <CardTitle>
          <h2>Appearance</h2>
        </CardTitle>
      </CardHeader>
      <CardContent className='flex flex-col divide-y'>
        <Row
          label={
            <span id={modeId} className='font-medium'>
              Mode
            </span>
          }
          description={
            <span className='text-sm text-muted-foreground'>
              System follows your device.
            </span>
          }
        >
          <div
            role='radiogroup'
            aria-labelledby={modeId}
            className='flex flex-wrap gap-4'
          >
            {modes.map((mode) => (
              <label
                key={mode.value}
                className='flex items-center gap-2 text-sm'
              >
                <input
                  type='radio'
                  name={modeId}
                  value={mode.value}
                  checked={theme === mode.value}
                  onChange={() => setTheme(mode.value)}
                  className='size-4 accent-primary'
                />
                {mode.label}
              </label>
            ))}
          </div>
        </Row>
        <Row
          label={
            <label htmlFor={paletteId} className='font-medium'>
              Theme
            </label>
          }
          description={
            <span className='text-sm text-muted-foreground'>
              Colours for the whole dashboard.
            </span>
          }
        >
          <NativeSelect
            id={paletteId}
            className='w-full sm:w-56'
            value={palette}
            onChange={(event) =>
              setPalette(
                palettes.find((p) => p.value === event.target.value)?.value ??
                  'mono'
              )
            }
          >
            {palettes.map((p) => (
              <option key={p.value} value={p.value}>
                {p.label}
              </option>
            ))}
          </NativeSelect>
        </Row>
        <Row
          label={
            <label htmlFor={matchId} className='font-medium'>
              Match OpenCode
            </label>
          }
          description={
            <span
              id={matchDescriptionId}
              className='text-sm text-muted-foreground'
            >
              {matchOpenCode
                ? following(openCode)
                : 'Use the theme and mode your OpenCode reports.'}
            </span>
          }
        >
          <input
            id={matchId}
            type='checkbox'
            checked={matchOpenCode}
            aria-describedby={matchDescriptionId}
            onChange={(event) => setMatchOpenCode(event.target.checked)}
            className='size-4 accent-primary'
          />
        </Row>
      </CardContent>
    </Card>
  )
}
