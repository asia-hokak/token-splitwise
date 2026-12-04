import { Show, createUniqueId } from 'solid-js'
import { useGroupOptions } from '@/hooks/use-options'
import { Select } from '@/vendor/opencode-ui/src/forms/select/select'

type Option = { id: string | null; name: string }

const allOption: Option = { id: null, name: 'All friends and groups' }

export function GroupFilter(props: {
  value: string | null
  onChange: (groupId: string | null) => void
}) {
  const id = createUniqueId()
  const groups = useGroupOptions()
  const options = (): Option[] => [allOption, ...(groups.data ?? [])]

  return (
    <div class='flex w-full flex-col gap-2 sm:w-64'>
      <span
        id={`${id}-label`}
        class='text-[13px] leading-4 font-medium text-v2-text-text-base'
      >
        Shared through
      </span>
      <Select
        // The trigger takes no aria-describedby, so the error joins its name.
        aria-labelledby={
          groups.isError ? `${id}-label ${id}-error` : `${id}-label`
        }
        appearance='large'
        class='w-full!'
        options={options()}
        current={options().find((option) => option.id === props.value)}
        // Kobalte shows a blank placeholder for the key ''.
        value={(option) => option.id ?? 'all'}
        label={(option) => option.name}
        disabled={!groups.data}
        onSelect={(option) => option && props.onChange(option.id)}
      />
      <Show when={groups.isError}>
        <p id={`${id}-error`} class='text-[12px] text-v2-state-fg-danger'>
          Couldn't load your groups.
        </p>
      </Show>
    </div>
  )
}
