import { useEffect, useId, useRef } from 'react'
import { BellOff, Check, CheckCheck } from 'lucide-react'
import { Button } from '@/components/ui/button'
import { DateTime } from '@/components/date-time'
import { ListRow, RowList } from '@/components/list-row'
import {
  PagedSection,
  errorMessage,
  toastError,
} from '@/components/paged-section'
import { EmptyState } from '@/components/states/empty-state'
import { type Notification, useMarkRead, useNotifications } from '../queries'

type NotificationItemProps = {
  notification: Notification
  marking: boolean
  onMarkRead: () => void
  markButtonRef: React.Ref<HTMLButtonElement>
}

function NotificationItem({
  notification,
  marking,
  onMarkRead,
  markButtonRef,
}: NotificationItemProps) {
  const unread = !notification.read_at
  const { title, body } = notification
  // Titles repeat ("Share revoked"), so the body is the message and the title
  // names its kind.
  const bodyId = useId()
  return (
    <ListRow
      title={body || title}
      titleId={body ? bodyId : undefined}
      titleClassName={unread ? 'font-semibold' : 'font-normal'}
      meta={
        <>
          {body && <>{title} · </>}
          <DateTime value={notification.created_at} />
        </>
      }
      status={
        unread && (
          <span className='flex items-center'>
            <span aria-hidden className='size-2 rounded-full bg-foreground' />
            <span className='sr-only'>Unread</span>
          </span>
        )
      }
      action={
        unread && (
          <Button
            ref={markButtonRef}
            variant='ghost'
            size='icon-sm'
            aria-label={`Mark “${title}” as read`}
            aria-describedby={body ? bodyId : undefined}
            disabled={marking}
            onClick={onMarkRead}
          >
            <Check aria-hidden />
          </Button>
        )
      }
    />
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
  const markButtons = useRef(new Map<string, HTMLButtonElement>())
  const list = useRef<HTMLUListElement>(null)
  const showAll = useRef<HTMLButtonElement>(null)
  const refocus = useRef<string[] | null>(null)

  const mark = (ids: string[], onSuccess?: () => void) =>
    markRead.mutate(ids, {
      onSuccess,
      onError: (error) =>
        toastError(error, "Couldn't mark notifications as read.", {
          description: errorMessage(error),
        }),
    })

  // Marking removes the focused button (or disables Mark all), dropping focus
  // to the page. onSuccess runs after the refresh but before the settling
  // render, which may skip the pending state; hence submittedAt.
  useEffect(() => {
    const candidates = refocus.current
    if (markRead.isPending || !candidates) return
    refocus.current = null
    const active = document.activeElement
    if (active && active !== document.body && !active.matches(':disabled')) {
      return
    }
    const nearest = candidates
      .map((id) => markButtons.current.get(id))
      .find(Boolean)
    ;(nearest ?? list.current ?? showAll.current)?.focus()
  }, [markRead.isPending, markRead.submittedAt])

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
                <Button ref={showAll} variant='outline' onClick={onShowAll}>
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
              onClick={() =>
                mark(unreadIds, () => {
                  refocus.current = []
                })
              }
            >
              <CheckCheck aria-hidden />
              Mark all as read
            </Button>
            <div className='rounded-md border px-3 has-[>ul:focus-visible]:border-ring has-[>ul:focus-visible]:ring-[3px] has-[>ul:focus-visible]:ring-ring/50 [&>ul]:outline-none'>
              <RowList ref={list} tabIndex={-1} label='Notifications'>
                {items.map((notification) => (
                  <NotificationItem
                    key={notification.id}
                    notification={notification}
                    marking={markRead.isPending}
                    onMarkRead={() => {
                      const at = unreadIds.indexOf(notification.id)
                      mark([notification.id], () => {
                        refocus.current = [
                          ...unreadIds.slice(at + 1),
                          ...unreadIds.slice(0, at).reverse(),
                        ]
                      })
                    }}
                    markButtonRef={(button) => {
                      if (!button) return
                      markButtons.current.set(notification.id, button)
                      return () => {
                        markButtons.current.delete(notification.id)
                      }
                    }}
                  />
                ))}
              </RowList>
            </div>
          </>
        )
      }}
    </PagedSection>
  )
}
