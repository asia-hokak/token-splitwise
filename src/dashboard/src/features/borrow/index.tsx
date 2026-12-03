import { Suspense, useMemo, useState } from 'react'
import { Inbox, Share2 } from 'lucide-react'
import { useGroupOptions } from '@/hooks/use-options'
import { Header } from '@/components/layout/header'
import { Main } from '@/components/layout/main'
import { PagedSection } from '@/components/paged-section'
import { EmptyState } from '@/components/states/empty-state'
import { ThemeSwitch } from '@/components/theme-switch'
import { useBorrowable, useOutgoingRequests } from './api'
import { BorrowDialogs } from './components/borrow-dialogs'
import { BorrowProvider } from './components/borrow-provider'
import { BorrowableTable } from './components/borrowable-table'
import { GroupFilter } from './components/group-filter'
import { OutgoingRequestsTable } from './components/outgoing-requests-table'

export function Borrow() {
  const [chosenGroupId, setGroupId] = useState<string | null>(null)
  // A group the caller has left drops out of the options; keeping it would
  // filter to its empty result while the select shows every group.
  const groups = useGroupOptions()
  const groupId = groups.data?.some((group) => group.id === chosenGroupId)
    ? chosenGroupId
    : null
  const borrowable = useBorrowable(groupId)
  const outgoing = useOutgoingRequests()
  // ShareRequest carries only provider_id; names come from the unfiltered
  // list so a group filter does not blank them out.
  const allBorrowable = useBorrowable(null)

  const providerNames = useMemo(
    () =>
      new Map(
        allBorrowable.data?.pages.flatMap((page) =>
          page.items.map((item) => [
            item.provider.id,
            item.provider.display_name,
          ])
        )
      ),
    [allBorrowable.data]
  )

  return (
    <BorrowProvider>
      <Header>
        <ThemeSwitch className='ms-auto' />
      </Header>

      <Main className='flex flex-1 flex-col gap-4 sm:gap-6'>
        <div className='flex flex-wrap items-end justify-between gap-4'>
          <div>
            <h1 className='text-2xl font-bold tracking-tight'>Borrow</h1>
            <p className='text-muted-foreground'>
              Providers and models shared with you.
            </p>
          </div>
          <GroupFilter value={groupId} onChange={setGroupId} />
        </div>

        <section
          aria-labelledby='borrowable-heading'
          className='flex flex-col gap-3'
        >
          <h2 id='borrowable-heading' className='text-lg font-semibold'>
            Shared with you
          </h2>
          <PagedSection
            query={borrowable}
            loadingLabel='Loading shared providers…'
            errorTitle="Couldn't load shared providers."
            empty={
              <EmptyState
                icon={Share2}
                title='Nothing is shared with you yet'
                description='When friends or groups make a provider visible to you, it appears here and you can ask for access.'
              />
            }
          >
            {(items) => <BorrowableTable data={items} />}
          </PagedSection>
        </section>

        <section
          aria-labelledby='requests-heading'
          className='flex flex-col gap-3'
        >
          <h2 id='requests-heading' className='text-lg font-semibold'>
            Your requests
          </h2>
          <PagedSection
            query={outgoing}
            loadingLabel='Loading your requests…'
            errorTitle="Couldn't load your requests."
            empty={
              <EmptyState
                icon={Inbox}
                title='No requests yet'
                description='Choose Ask on a shared provider to request access.'
              />
            }
          >
            {(items) => (
              <OutgoingRequestsTable
                data={items}
                providerNames={providerNames}
              />
            )}
          </PagedSection>
        </section>
      </Main>

      <Suspense fallback={null}>
        <BorrowDialogs />
      </Suspense>
    </BorrowProvider>
  )
}
