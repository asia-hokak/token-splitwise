import { getRouteApi } from '@tanstack/react-router'
import { Tabs, TabsContent, TabsList, TabsTrigger } from '@/components/ui/tabs'
import { Header } from '@/components/layout/header'
import { Main } from '@/components/layout/main'
import { ThemeSwitch } from '@/components/theme-switch'
import { ApiKeysSection } from './components/api-keys-section'
import { AppearanceSection } from './components/appearance-section'
import { ConnectOpenCodeCard } from './components/connect-opencode-card'
import { FriendRequests } from './components/friend-requests'
import { FriendsList } from './components/friends-list'
import { GroupsSection } from './components/groups-section'
import { ProfileCard } from './components/profile-card'
import { SecurityCard } from './components/security-card'
import { type SettingsTab, settingsTabs } from './search'

const route = getRouteApi('/_authenticated/settings')

export function SettingsPage() {
  return <Settings tab={route.useSearch().tab} />
}

export function Settings({ tab = 'profile' }: { tab?: SettingsTab }) {
  return (
    <>
      <Header>
        <ThemeSwitch className='ms-auto' />
      </Header>

      <Main className='flex flex-1 flex-col gap-4 sm:gap-6'>
        <div>
          <h1 className='text-2xl font-bold tracking-tight'>Settings</h1>
          <p className='text-muted-foreground'>
            Your profile, security, API keys, friends, groups and appearance.
          </p>
        </div>
        <Tabs key={tab} defaultValue={tab} className='gap-4'>
          <TabsList>
            {settingsTabs.map(({ tab: value, label }) => (
              <TabsTrigger key={value} value={value}>
                {label}
              </TabsTrigger>
            ))}
          </TabsList>
          <TabsContent value='profile' className='flex flex-col gap-4'>
            <ProfileCard />
            <SecurityCard />
          </TabsContent>
          <TabsContent value='api-keys' className='flex flex-col gap-4'>
            <ConnectOpenCodeCard />
            <ApiKeysSection />
          </TabsContent>
          <TabsContent value='friends' className='flex flex-col gap-4'>
            <FriendRequests />
            <FriendsList />
          </TabsContent>
          <TabsContent value='groups'>
            <GroupsSection />
          </TabsContent>
          <TabsContent value='appearance'>
            <AppearanceSection />
          </TabsContent>
        </Tabs>
      </Main>
    </>
  )
}
