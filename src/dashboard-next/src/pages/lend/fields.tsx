import { type JSX, type ParentProps, Show, createUniqueId } from 'solid-js'
import { Select } from '@/vendor/opencode-ui/src/forms/select/select'
import { DialogBody } from '@/vendor/opencode-ui/src/overlays/dialog/dialog'

// dialog.css clips the body (unlayered, so utilities can't override it); the
// fields scroll inside it and the footer stays put.
export function ScrollBody(props: ParentProps) {
  return (
    <DialogBody>
      <div class='flex min-h-0 flex-1 flex-col gap-4 overflow-y-auto px-4 pb-1'>
        {props.children}
      </div>
    </DialogBody>
  )
}

export function FieldError(props: { id: string; message?: string }) {
  return (
    <Show when={props.message}>
      <p id={props.id} class='text-[12px] leading-4 text-v2-state-fg-danger'>
        {props.message}
      </p>
    </Show>
  )
}

export function RootError(props: { message?: string }) {
  return (
    <Show when={props.message}>
      <p role='alert' class='text-[13px] text-v2-state-fg-danger'>
        {props.message}
      </p>
    </Show>
  )
}

export function SelectField<T>(props: {
  label: string
  options: T[]
  current: T | undefined
  value: (option: T) => string
  optionLabel: (option: T) => string
  onSelect: (option: T) => void
  placeholder?: string
  description?: JSX.Element
  error?: string
  disabled?: boolean
  // Lets focusFirstInvalid find it.
  field?: string
}) {
  const id = createUniqueId()
  return (
    <div class='flex flex-col gap-2' data-field={props.field}>
      <span
        id={`${id}-label`}
        class='text-[13px] leading-4 font-medium text-v2-text-text-base'
      >
        {props.label}
      </span>
      <Select
        aria-labelledby={`${id}-label`}
        appearance='large'
        class='w-full!'
        sameWidth
        options={props.options}
        current={props.current}
        value={props.value}
        label={props.optionLabel}
        placeholder={props.placeholder}
        invalid={!!props.error}
        disabled={props.disabled}
        onSelect={(option) => option !== null && props.onSelect(option)}
      />
      <Show when={props.description}>
        <p class='text-[12px] leading-4 text-v2-text-text-muted'>
          {props.description}
        </p>
      </Show>
      <FieldError id={`${id}-error`} message={props.error} />
    </div>
  )
}

// On a failed submit, focus the first field (in the given order) with an error.
export function focusFirstInvalid(
  form: HTMLElement,
  order: readonly string[],
  errors: Partial<Record<string, string>>
) {
  const field = order.find((name) => errors[name])
  if (!field) return
  const marked = form.querySelector<HTMLElement>(`[data-field="${field}"]`)
  const target = marked?.matches('input, button')
    ? marked
    : marked?.querySelector<HTMLElement>('[data-component="select-v2"], input')
  target?.focus()
}
