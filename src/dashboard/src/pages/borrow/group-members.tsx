import { For } from 'solid-js'
import { unwrap } from '@token-splitwise/sdk'
import { PagedSection } from '@/components/paged-section'
import { EmptyState } from '@/components/states'
import { api } from '@/lib/api'
import { isolate } from '@/lib/format'
import { usePagedQuery } from '@/lib/paging'
import { Popover } from '@/vendor/opencode-ui/src/components/popover'

// Same key as Settings' group detail, which caches this endpoint the same way.
function MemberList(props: { groupId: string }) {
  const members = usePagedQuery(() => ({
    queryKey: ['groups', 'members', props.groupId],
    fetchPage: ({ cursor, limit, signal }) =>
      unwrap(
        api.GET('/groups/{groupId}/members', {
          params: {
            path: { groupId: props.groupId },
            query: { cursor, limit },
          },
          signal,
        })
      ),
  }))

  return (
    <PagedSection
      query={members}
      loadingLabel='Loading members…'
      errorTitle="Couldn't load members."
      empty={<EmptyState title='No members' />}
    >
      {(items) => (
        <ul class='flex max-h-64 flex-col gap-2 overflow-y-auto'>
          <For each={items()}>
            {({ user }) => (
              <li class='text-[13px]'>
                <p class='wrap-anywhere text-v2-text-text-base'>
                  {user.display_name}
                </p>
                <p class='text-[12px] wrap-anywhere text-v2-text-text-muted'>
                  @{user.handle}
                </p>
              </li>
            )}
          </For>
        </ul>
      )}
    </PagedSection>
  )
}

// The popover mounts its body, and so fetches the members, only while open.
export function GroupMembers(props: { groupId: string; name: string }) {
  const label = () => `Members of ${isolate(props.name)}`
  return (
    <Popover
      placement='bottom-start'
      class='w-64 max-w-[calc(100vw-2rem)]'
      triggerAs='button'
      triggerProps={{
        type: 'button',
        'aria-label': label(),
        class:
          'text-[12px] text-v2-text-text-base underline underline-offset-4',
      }}
      trigger='Members'
      title={<span class='wrap-anywhere'>{label()}</span>}
    >
      <MemberList groupId={props.groupId} />
    </Popover>
  )
}
