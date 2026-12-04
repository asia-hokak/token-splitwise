import { useState } from 'react'
import { Users } from 'lucide-react'
import { toast } from 'sonner'
import { Button } from '@/components/ui/button'
import { Card, CardContent, CardHeader, CardTitle } from '@/components/ui/card'
import {
  Table,
  TableBody,
  TableCaption,
  TableCell,
  TableHead,
  TableHeader,
  TableRow,
} from '@/components/ui/table'
import { ConfirmDialog } from '@/components/confirm-dialog'
import { DateOnly } from '@/components/date-time'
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
            <Table>
              <TableCaption className='sr-only'>Friends</TableCaption>
              <TableHeader>
                <TableRow>
                  <TableHead>Friend</TableHead>
                  <TableHead>Since</TableHead>
                  <TableHead className='text-end'>Balance</TableHead>
                  <TableHead className='text-end'>
                    <span className='sr-only'>Actions</span>
                  </TableHead>
                </TableRow>
              </TableHeader>
              <TableBody>
                {items.map((friend) => (
                  <TableRow key={friend.user.id}>
                    <TableCell>
                      <p className='w-max max-w-56 font-medium wrap-anywhere whitespace-normal'>
                        {friend.user.display_name}
                      </p>
                      <p className='text-muted-foreground'>
                        @{friend.user.handle}
                      </p>
                    </TableCell>
                    <TableCell>
                      <DateOnly value={friend.since} />
                    </TableCell>
                    <TableCell className='text-end'>
                      <Money value={friend.net} signed />
                    </TableCell>
                    <TableCell className='text-end'>
                      <Button
                        variant='outline'
                        size='sm'
                        aria-label={`Remove ${friend.user.display_name}`}
                        onClick={() => setRemoving(friend)}
                      >
                        Remove
                      </Button>
                    </TableCell>
                  </TableRow>
                ))}
              </TableBody>
            </Table>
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
