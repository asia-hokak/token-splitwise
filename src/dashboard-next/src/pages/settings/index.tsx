import { For } from 'solid-js'
import { useSearchParams } from '@solidjs/router'
import { Page } from '@/components/page'
import { Tabs } from '@/vendor/opencode-ui/src/navigation/tabs/tabs'
import { ApiKeysSection, ConnectOpenCodeCard } from './api-keys'
import { Appearance } from './appearance'
import { FriendRequests, FriendsList } from './friends'
import { GroupsSection } from './groups'
import { ProfileCard, SecurityCard } from './profile'

export const settingsTabs = [
  { tab: 'profile', label: 'Profile' },
  { tab: 'api-keys', label: 'API keys' },
  { tab: 'friends', label: 'Friends' },
  { tab: 'groups', label: 'Groups' },
  { tab: 'appearance', label: 'Appearance' },
] as const
type SettingsTab = (typeof settingsTabs)[number]['tab']

// The tab lives in ?tab=, and choosing one pushes a history entry, so Back
// returns to the previous tab. An unknown value shows the first tab.
export default function SettingsPage() {
  const [search, setSearch] = useSearchParams<{ tab?: string }>()
  const tab = (): SettingsTab =>
    settingsTabs.find(({ tab }) => tab === search.tab)?.tab ?? 'profile'

  return (
    <Page title='Settings'>
      <Tabs
        class='max-w-[720px]'
        variant='line'
        value={tab()}
        onChange={(value) => setSearch({ tab: value })}
      >
        <Tabs.List>
          <For each={settingsTabs}>
            {({ tab, label }) => (
              <Tabs.Trigger value={tab}>{label}</Tabs.Trigger>
            )}
          </For>
        </Tabs.List>
        <Tabs.Content value='profile' class='flex flex-col gap-4 pt-4'>
          <ProfileCard />
          <SecurityCard />
        </Tabs.Content>
        <Tabs.Content value='api-keys' class='flex flex-col gap-4 pt-4'>
          <ConnectOpenCodeCard />
          <ApiKeysSection />
        </Tabs.Content>
        <Tabs.Content value='friends' class='flex flex-col gap-4 pt-4'>
          <FriendRequests />
          <FriendsList />
        </Tabs.Content>
        <Tabs.Content value='groups' class='pt-4'>
          <GroupsSection />
        </Tabs.Content>
        <Tabs.Content value='appearance' class='pt-4'>
          <Appearance />
        </Tabs.Content>
      </Tabs>
    </Page>
  )
}
