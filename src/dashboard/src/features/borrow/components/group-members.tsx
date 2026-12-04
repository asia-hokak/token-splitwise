import { useId } from 'react'
import { Button } from '@/components/ui/button'
import {
  Popover,
  PopoverContent,
  PopoverTrigger,
} from '@/components/ui/popover'
import { PagedSection } from '@/components/paged-section'
import { EmptyState } from '@/components/states/empty-state'
import { useGroupMembers } from '@/features/settings/queries'

function MemberList({ groupId }: { groupId: string }) {
  const members = useGroupMembers(groupId)
  return (
    <PagedSection
      query={members}
      loadingLabel='Loading members…'
      errorTitle="Couldn't load members."
      empty={<EmptyState title='No members' />}
    >
      {(items) => (
        <ul className='flex max-h-64 flex-col gap-2 overflow-y-auto'>
          {items.map(({ user }) => (
            <li key={user.id} className='text-sm'>
              <p className='wrap-anywhere'>{user.display_name}</p>
              <p className='text-xs wrap-anywhere text-muted-foreground'>
                @{user.handle}
              </p>
            </li>
          ))}
        </ul>
      )}
    </PagedSection>
  )
}

// The list mounts, and so is fetched, only while the popover is open.
export function GroupMembers({
  groupId,
  name,
}: {
  groupId: string
  name: string
}) {
  const headingId = useId()
  const label = `Members of ${name}`
  return (
    <Popover>
      <PopoverTrigger asChild>
        <Button
          variant='link'
          size='sm'
          className='h-auto p-0 text-xs'
          aria-label={label}
        >
          Members
        </Button>
      </PopoverTrigger>
      <PopoverContent
        align='start'
        collisionPadding={8}
        aria-labelledby={headingId}
        className='flex w-64 max-w-[calc(100vw-2rem)] flex-col gap-3'
      >
        <h3 id={headingId} className='text-sm font-semibold wrap-anywhere'>
          {label}
        </h3>
        <MemberList groupId={groupId} />
      </PopoverContent>
    </Popover>
  )
}
