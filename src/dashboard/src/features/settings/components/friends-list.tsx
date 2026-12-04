import { useState } from 'react'
import { Users } from 'lucide-react'
import { toast } from 'sonner'
import { Card, CardContent, CardHeader, CardTitle } from '@/components/ui/card'
import { ConfirmDialog } from '@/components/confirm-dialog'
import { DateOnly } from '@/components/date-time'
import { ListRow, RowList } from '@/components/list-row'
import { Money } from '@/components/money'
import { PagedSection } from '@/components/paged-section'
import { EmptyState } from '@/components/states/empty-state'
import { type Friend, useFriends, useRemoveFriend } from '../queries'

export function FriendsList() {
  const friends = useFriends()
  const removeFriend = useRemoveFriend()
  const [removing, setRemoving] = useState<Friend | null>(null)

  return (
    <Card>
      <CardHeader>
        <CardTitle>
          <h2>Friends</h2>
        </CardTitle>
        <p className='text-sm text-muted-foreground'>
          A positive balance means they owe you.
        </p>
      </CardHeader>
      <CardContent>
        <PagedSection
          query={friends}
          loadingLabel='Loading friends…'
          errorTitle="Couldn't load friends."
          empty={
            <EmptyState
              icon={Users}
              title='No friends yet'
              description='Send a request by handle. Once accepted, you can share providers directly.'
            />
          }
        >
          {(items) => (
            <RowList label='Friends'>
              {items.map((friend) => (
                <ListRow
                  key={friend.user.id}
                  title={friend.user.display_name}
                  meta={
                    <>
                      @{friend.user.handle} · Since{' '}
                      <DateOnly value={friend.since} />
                    </>
                  }
                  status={
                    <span>
                      <span className='sr-only'>Balance </span>
                      <Money value={friend.net} signed />
                    </span>
                  }
                  menu={[
                    {
                      label: 'Remove',
                      destructive: true,
                      onSelect: () => setRemoving(friend),
                    },
                  ]}
                />
              ))}
            </RowList>
          )}
        </PagedSection>
      </CardContent>

      {removing && (
        <ConfirmDialog
          open
          onOpenChange={(open) => !open && setRemoving(null)}
          title={`Remove ${removing.user.display_name}?`}
          description={`This revokes direct shares between you and @${removing.user.handle} in both directions. Your balance with them stays.`}
          confirmLabel='Remove friend'
          destructive
          onConfirm={async () => {
            const name = removing.user.display_name
            const result = await removeFriend.mutateAsync(removing.user.id)
            toast.success(
              result === 'gone'
                ? `${name} was already removed.`
                : `Removed ${name}.`
            )
          }}
        />
      )}
    </Card>
  )
}
