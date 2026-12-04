import { useState } from 'react'
import { Tabs, TabsContent, TabsList, TabsTrigger } from '@/components/ui/tabs'
import { Header } from '@/components/layout/header'
import { Main } from '@/components/layout/main'
import { NotificationList } from './components/notification-list'

export function Notifications() {
  const [view, setView] = useState('all')

  return (
    <>
      <Header title='Notifications' />

      <Main className='flex flex-1 flex-col gap-4 sm:gap-6'>
        <Tabs value={view} onValueChange={setView} className='gap-4'>
          <TabsList>
            <TabsTrigger value='all'>All</TabsTrigger>
            <TabsTrigger value='unread'>Unread</TabsTrigger>
          </TabsList>
          <TabsContent value='all'>
            <NotificationList unreadOnly={false} />
          </TabsContent>
          <TabsContent value='unread'>
            <NotificationList unreadOnly onShowAll={() => setView('all')} />
          </TabsContent>
        </Tabs>
      </Main>
    </>
  )
}
