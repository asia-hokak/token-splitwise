import { createEffect, createMemo, createSignal } from 'solid-js'
import { useQueryClient } from '@tanstack/solid-query'
import { Page } from '@/components/page'
import { PagedSection } from '@/components/paged-section'
import { EmptyState } from '@/components/states'
import { useGroupOptions } from '@/hooks/use-options'
import { isStatus } from '@/lib/api'
import { isolate } from '@/lib/format'
import { pagedItems } from '@/lib/paging'
import { BorrowableList } from './borrowable-list'
import { GroupFilter } from './group-filter'
import { OutgoingRequestsList } from './outgoing-requests'
import { useBorrowable, useOutgoingRequests } from './queries'

export default function BorrowPage() {
  const queryClient = useQueryClient()
  const [chosenGroupId, setGroupId] = createSignal<string | null>(null)
  // A group the caller has left drops out of the options; keeping it would
  // filter to its empty result while the select shows every group.
  const groups = useGroupOptions()
  const chosenGroup = () =>
    groups.data?.find((group) => group.id === chosenGroupId())
  const groupId = () => (chosenGroup() ? chosenGroupId() : null)
  const borrowable = useBorrowable(groupId)
  // A 404 for the filtered group means we left it; refetching the groups
  // drops it from the options, which resets groupId and ends this.
  createEffect(() => {
    if (groupId() !== null && isStatus(borrowable.error, 404))
      void queryClient.invalidateQueries({ queryKey: ['groups'] })
  })
  const outgoing = useOutgoingRequests()
  // ShareRequest carries only provider_id; names come from the unfiltered
  // list so a group filter does not blank them out.
  const allBorrowable = useBorrowable(() => null)
  const providerNames = createMemo(
    () =>
      new Map(
        pagedItems(allBorrowable).map((item) => [
          item.provider.id,
          item.provider.display_name,
        ])
      )
  )

  return (
    <Page title='Borrow'>
      <section aria-labelledby='borrowable-heading' class='flex flex-col gap-3'>
        <div class='flex flex-wrap items-end justify-between gap-2'>
          <h2
            id='borrowable-heading'
            class='text-[15px] font-medium text-v2-text-text-base'
          >
            Shared with you
          </h2>
          <GroupFilter value={groupId()} onChange={setGroupId} />
        </div>
        <PagedSection
          query={borrowable}
          loadingLabel='Loading shared providers…'
          errorTitle="Couldn't load shared providers."
          empty={
            groupId() ? (
              <EmptyState
                icon='share'
                title={`Nothing is shared in ${isolate(chosenGroup()?.name ?? 'this group')} yet`}
                description='Choose All friends and groups to see everything shared with you.'
              />
            ) : (
              <EmptyState
                icon='share'
                title='Nothing is shared with you yet'
                description='When friends or groups make a provider visible to you, it appears here and you can ask for access.'
              />
            )
          }
        >
          {(items) => <BorrowableList items={items()} />}
        </PagedSection>
      </section>

      <section aria-labelledby='requests-heading' class='flex flex-col gap-3'>
        <h2
          id='requests-heading'
          class='text-[15px] font-medium text-v2-text-text-base'
        >
          Your requests
        </h2>
        <PagedSection
          query={outgoing}
          loadingLabel='Loading your requests…'
          errorTitle="Couldn't load your requests."
          empty={
            <EmptyState
              icon='archive'
              title='No requests yet'
              description='Choose Ask on a shared provider to request access.'
            />
          }
        >
          {(items) => (
            <OutgoingRequestsList
              items={items()}
              providerNames={providerNames()}
            />
          )}
        </PagedSection>
      </section>
    </Page>
  )
}
