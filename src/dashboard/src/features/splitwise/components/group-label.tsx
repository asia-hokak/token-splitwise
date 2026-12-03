import { useGroupOptions } from '@/hooks/use-options'

// Names the group an expense, usage event or settlement was booked under.
// Nothing shows until the groups load; a group missing from your list is one
// you left or that was deleted.
export function GroupLabel({ groupId }: { groupId: string | undefined }) {
  const groups = useGroupOptions()
  if (!groupId || !groups.data) return null
  const name = groups.data.find((group) => group.id === groupId)?.name
  return (
    <p className='w-max max-w-56 text-xs wrap-anywhere whitespace-normal text-muted-foreground'>
      {name ? `Group: ${name}` : "A group you're not in"}
    </p>
  )
}
