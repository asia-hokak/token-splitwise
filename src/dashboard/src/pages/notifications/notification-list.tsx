import { For, Show, createEffect, createUniqueId, on } from 'solid-js'
import { Icon } from '@opencode/ui/icon'
import { IconButton } from '@opencode/ui/icon-button'
import { DateTime } from '@/components/date-time'
import { ListRow, RowList } from '@/components/list-row'
import { PagedSection } from '@/components/paged-section'
import { EmptyState } from '@/components/states'
import { errorMessage, toastError } from '@/lib/errors'
import { isolate } from '@/lib/format'
import { pagedItems } from '@/lib/paging'
import { Button } from '@/vendor/opencode-ui/src/actions/button/button'
import { type Notification, useMarkRead, useNotifications } from './queries'

function NotificationItem(props: {
  notification: Notification
  marking: boolean
  onMarkRead: () => void
}) {
  const unread = () => !props.notification.read_at
  // Titles repeat ("Share revoked"), so the body is the message and the title
  // names its kind.
  const bodyId = createUniqueId()
  const describedBy = () => (props.notification.body ? bodyId : undefined)
  return (
    <ListRow
      title={props.notification.body || props.notification.title}
      titleId={describedBy()}
      titleClass={unread() ? '' : 'font-regular!'}
      meta={
        <>
          <Show when={props.notification.body}>
            <bdi>{props.notification.title}</bdi> ·{' '}
          </Show>
          <DateTime value={props.notification.created_at} />
        </>
      }
      status={
        unread() && (
          <span class='flex items-center'>
            <span
              aria-hidden='true'
              class='size-2 rounded-full bg-current text-v2-text-text-base'
            />
            <span class='sr-only'>Unread</span>
          </span>
        )
      }
      action={
        unread() && (
          <IconButton
            data-mark-read={props.notification.id}
            variant='ghost'
            icon={<Icon name='check' />}
            aria-label={`Mark “${isolate(props.notification.title)}” as read`}
            aria-describedby={describedBy()}
            disabled={props.marking}
            onClick={() => props.onMarkRead()}
          />
        )
      }
    />
  )
}

export function NotificationList(props: {
  unreadOnly: boolean
  onShowAll?: () => void
}) {
  const notifications = useNotifications(() => props.unreadOnly)
  const markRead = useMarkRead()
  const unreadIds = () =>
    pagedItems(notifications)
      .filter((item) => !item.read_at)
      .map(({ id }) => id)
  let list: HTMLUListElement | undefined
  let showAll: HTMLButtonElement | undefined
  let refocus: string[] | null = null

  const mark = (ids: string[], onSuccess: () => void) =>
    markRead.mutate(ids, {
      onSuccess,
      onError: (error) =>
        toastError(error, "Couldn't mark notifications as read.", {
          description: errorMessage(error),
        }),
    })

  // Marking removes the focused button (or disables Mark all), dropping focus
  // to the page. The mutation settles before the refreshed rows render, so
  // wait for both.
  createEffect(
    on(
      () => [markRead.isPending, notifications.isFetching],
      ([pending, fetching]) => {
        const candidates = refocus
        if (pending || fetching || !candidates) return
        refocus = null
        const active = document.activeElement
        if (active && active !== document.body && !active.matches(':disabled'))
          return
        const nearest = candidates
          .map((id) =>
            list?.querySelector<HTMLButtonElement>(
              `[data-mark-read="${CSS.escape(id)}"]`
            )
          )
          .find(Boolean)
        const target = [nearest, list, showAll].find((el) => el?.isConnected)
        target?.focus()
      }
    )
  )

  return (
    <PagedSection
      query={notifications}
      loadingLabel='Loading notifications…'
      errorTitle="Couldn't load notifications."
      empty={
        <Show
          when={props.unreadOnly}
          fallback={
            <EmptyState
              icon='notifications'
              title='No notifications yet'
              description='Share requests, decisions, usage limits and settlements show up here as they happen.'
            />
          }
        >
          <EmptyState
            icon='circle-check'
            title='You are all caught up'
            description='No unread notifications.'
            action={
              <Show when={props.onShowAll}>
                {(onShowAll) => (
                  <Button
                    ref={(el: HTMLButtonElement) => (showAll = el)}
                    onClick={() => onShowAll()()}
                  >
                    Show all notifications
                  </Button>
                )}
              </Show>
            }
          />
        </Show>
      }
    >
      {(items) => (
        <div class='flex flex-col gap-2'>
          <Button
            size='small'
            icon='check'
            class='self-start'
            variant={markRead.isPending ? 'loading' : 'neutral'}
            disabled={unreadIds().length === 0 || markRead.isPending}
            onClick={() =>
              mark(unreadIds(), () => {
                refocus = []
              })
            }
          >
            Mark all as read
          </Button>
          <div class='rounded-[6px] border border-v2-border-border-base px-3 has-[>ul:focus-visible]:outline-2 has-[>ul:focus-visible]:outline-v2-border-border-focus [&>ul]:outline-none'>
            <RowList
              ref={(el) => (list = el)}
              tabIndex={-1}
              label='Notifications'
            >
              <For each={items()}>
                {(notification) => (
                  <NotificationItem
                    notification={notification}
                    marking={markRead.isPending}
                    onMarkRead={() => {
                      const ids = unreadIds()
                      const at = ids.indexOf(notification.id)
                      mark([notification.id], () => {
                        refocus = [
                          ...ids.slice(at + 1),
                          ...ids.slice(0, at).reverse(),
                        ]
                      })
                    }}
                  />
                )}
              </For>
            </RowList>
          </div>
        </div>
      )}
    </PagedSection>
  )
}
