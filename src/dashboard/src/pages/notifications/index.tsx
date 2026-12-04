import { createSignal } from 'solid-js'
import { Page } from '@/components/page'
import { Tabs } from '@/vendor/opencode-ui/src/navigation/tabs/tabs'
import { NotificationList } from './notification-list'

export default function NotificationsPage() {
  const [view, setView] = createSignal('all')

  return (
    <Page title='Notifications'>
      <Tabs variant='line' value={view()} onChange={setView}>
        <Tabs.List>
          <Tabs.Trigger value='all'>All</Tabs.Trigger>
          <Tabs.Trigger value='unread'>Unread</Tabs.Trigger>
        </Tabs.List>
        <Tabs.Content value='all' class='pt-4'>
          <NotificationList unreadOnly={false} />
        </Tabs.Content>
        <Tabs.Content value='unread' class='pt-4'>
          <NotificationList unreadOnly onShowAll={() => setView('all')} />
        </Tabs.Content>
      </Tabs>
    </Page>
  )
}
