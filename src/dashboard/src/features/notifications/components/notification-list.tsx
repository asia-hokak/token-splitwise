import { useId } from 'react'
import { BellOff, Check, CheckCheck } from 'lucide-react'
import { toast } from 'sonner'
import { cn } from '@/lib/utils'
import { Badge } from '@/components/ui/badge'
import { Button } from '@/components/ui/button'
import { DateTime } from '@/components/date-time'
import { PagedSection, errorMessage } from '@/components/paged-section'
import { EmptyState } from '@/components/states/empty-state'
import { type Notification, useMarkRead, useNotifications } from '../queries'

type NotificationItemProps = {
  notification: Notification
  marking: boolean
  onMarkRead: () => void
}

function NotificationItem({
  notification,
  marking,
  onMarkRead,
}: NotificationItemProps) {
  const unread = !notification.read_at
  // Titles repeat ("Share revoked"); the body says which one this is.
  const bodyId = useId()
  return (
    <li className='flex items-start gap-3 py-3'>
      <div className='flex min-w-0 flex-1 flex-col gap-1'>
        <div className='flex flex-wrap items-center gap-2'>
          <p
            className={cn(
              'font-medium break-words',
              !unread && 'text-muted-foreground'
            )}
          >
            {notification.title}
          </p>
          {unread && <Badge variant='secondary'>Unread</Badge>}
        </div>
        {notification.body && (
          <p id={bodyId} className='text-sm break-words text-muted-foreground'>
            {notification.body}
          </p>
        )}
        <DateTime
          value={notification.created_at}
          className='text-xs text-muted-foreground'
        />
      </div>
      {unread && (
        <Button
          variant='ghost'
          size='icon-sm'
          aria-label={`Mark “${notification.title}” as read`}
          aria-describedby={notification.body ? bodyId : undefined}
          disabled={marking}
          onClick={onMarkRead}
        >
          <Check aria-hidden />
        </Button>
      )}
    </li>
  )
}

type NotificationListProps = {
  unreadOnly: boolean
  onShowAll?: () => void
}

export function NotificationList({
  unreadOnly,
  onShowAll,
}: NotificationListProps) {
  const notifications = useNotifications(unreadOnly)
  const markRead = useMarkRead()

  const mark = (ids: string[]) =>
    markRead.mutate(ids, {
      onError: (error) =>
        toast.error("Couldn't mark notifications as read.", {
          description: errorMessage(error),
        }),
    })

  return (
    <PagedSection
      query={notifications}
      loadingLabel='Loading notifications…'
      errorTitle="Couldn't load notifications."
      empty={
        unreadOnly ? (
          <EmptyState
            icon={CheckCheck}
            title='You are all caught up'
            description='No unread notifications.'
            action={
              onShowAll && (
                <Button variant='outline' onClick={onShowAll}>
                  Show all notifications
                </Button>
              )
            }
          />
        ) : (
          <EmptyState
            icon={BellOff}
            title='No notifications yet'
            description='Share requests, decisions, usage limits and settlements show up here as they happen.'
          />
        )
      }
    >
      {(items) => {
        const unreadIds = items
          .filter((item) => !item.read_at)
          .map(({ id }) => id)
        return (
          <>
            <Button
              variant='outline'
              size='sm'
              className='self-start'
              disabled={unreadIds.length === 0 || markRead.isPending}
              aria-busy={markRead.isPending}
              onClick={() => mark(unreadIds)}
            >
              <CheckCheck aria-hidden />
              Mark all as read
            </Button>
            <ul className='divide-y rounded-md border px-4'>
              {items.map((notification) => (
                <NotificationItem
                  key={notification.id}
                  notification={notification}
                  marking={markRead.isPending}
                  onMarkRead={() => mark([notification.id])}
                />
              ))}
            </ul>
          </>
        )
      }}
    </PagedSection>
  )
}
