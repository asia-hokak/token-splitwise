import { useId } from 'react'
import { useGroupOptions } from '@/hooks/use-options'
import { Label } from '@/components/ui/label'
import { NativeSelect } from '@/components/ui/native-select'

type GroupFilterProps = {
  value: string | null
  onChange: (groupId: string | null) => void
}

export function GroupFilter({ value, onChange }: GroupFilterProps) {
  const id = useId()
  const groups = useGroupOptions()

  return (
    <div className='flex w-full flex-col gap-2 sm:w-64'>
      <Label htmlFor={id}>Shared through</Label>
      <NativeSelect
        id={id}
        value={value ?? ''}
        disabled={!groups.data}
        onChange={(event) => onChange(event.target.value || null)}
      >
        <option value=''>All friends and groups</option>
        {groups.data?.map((group) => (
          <option key={group.id} value={group.id}>
            {group.name}
          </option>
        ))}
      </NativeSelect>
      {groups.isError && (
        <p className='text-sm text-destructive'>
          Couldn&apos;t load your groups.
        </p>
      )}
    </div>
  )
}
