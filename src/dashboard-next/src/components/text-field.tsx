import { type ComponentProps, Show, createUniqueId, splitProps } from 'solid-js'
import { TextInput } from '@/vendor/opencode-ui/src/forms/text-input/text-input'

type TextFieldProps = Omit<
  ComponentProps<typeof TextInput>,
  'value' | 'onInput' | 'invalid'
> & {
  label: string
  value: string
  onValue: (value: string) => void
  description?: string
  error?: string
  // An alert outside the field that also explains it, e.g. wrong credentials.
  alertId?: string
}

// The vendored Field rewrites aria-describedby on its control, so the label,
// help and error are wired here instead.
export function TextField(props: TextFieldProps) {
  const [local, input] = splitProps(props, [
    'label',
    'value',
    'onValue',
    'description',
    'error',
    'alertId',
  ])
  const id = createUniqueId()
  const describedBy = () =>
    [
      local.description && `${id}-description`,
      local.error && `${id}-error`,
      local.alertId,
    ]
      .filter(Boolean)
      .join(' ') || undefined

  return (
    <div class='flex flex-col gap-2'>
      <label
        for={id}
        class='text-[13px] leading-4 font-medium text-v2-text-text-base'
      >
        {local.label}
      </label>
      <TextInput
        {...input}
        id={id}
        appearance='large'
        value={local.value}
        onInput={(event) => local.onValue(event.currentTarget.value)}
        invalid={!!local.error || !!local.alertId}
        aria-describedby={describedBy()}
      />
      <Show when={local.description}>
        <p
          id={`${id}-description`}
          class='text-[12px] leading-4 text-v2-text-text-muted'
        >
          {local.description}
        </p>
      </Show>
      <Show when={local.error}>
        <p
          id={`${id}-error`}
          class='text-[12px] leading-4 text-v2-state-fg-danger'
        >
          {local.error}
        </p>
      </Show>
    </div>
  )
}
