import { createUniqueId } from 'solid-js'
import { Select } from '@/vendor/opencode-ui/src/forms/select/select'

export type FilterOption = { value: string; label: string }

// The "Show" filter above a ledger.
export function FilterSelect(props: {
  options: FilterOption[]
  value: string
  onValue: (value: string) => void
}) {
  const labelId = createUniqueId()
  // The select's width is relative to its wrapping root, which only a column
  // stretches.
  return (
    <div class='flex flex-col gap-2 sm:flex-row sm:items-center'>
      <span id={labelId} class='text-[13px] font-medium text-v2-text-text-base'>
        Show
      </span>
      <Select
        aria-labelledby={labelId}
        appearance='large'
        placement='bottom-start'
        class='w-full! sm:w-64!'
        options={props.options}
        current={props.options.find((option) => option.value === props.value)}
        value={(option) => option.value}
        label={(option) => option.label}
        onSelect={(option) => option && props.onValue(option.value)}
      />
    </div>
  )
}
