import { For, Show, createSignal } from 'solid-js'
import { showDialog } from '@/components/focus'
import { ListRow, RowList } from '@/components/list-row'
import { PagedSection } from '@/components/paged-section'
import { EmptyState } from '@/components/states'
import { describeError, toastError } from '@/lib/errors'
import { isolate } from '@/lib/format'
import { notify } from '@/lib/notify'
import { Button } from '@/vendor/opencode-ui/src/actions/button/button'
import { useDialog } from '@/vendor/opencode-ui/src/context/dialog'
import { GroupDetail } from './group-detail'
import { GroupFormDialog, RoleBadge } from './group-parts'
import { Card, focusContent } from './parts'
import { useCreateGroup, useGroups } from './queries'

function memberCount(count: number) {
  return count === 1 ? '1 member' : `${count} members`
}

export function GroupsSection() {
  const dialog = useDialog()
  const groups = useGroups()
  const createGroup = useCreateGroup()
  const [selectedId, setSelectedId] = createSignal<string>()

  function openCreate() {
    void showDialog(dialog, () => (
      <GroupFormDialog
        onSubmit={async ({ name, description }) => {
          try {
            const group = await createGroup.mutateAsync(
              description ? { name, description } : { name }
            )
            notify({ variant: 'success', title: `Created ${group.name}.` })
            dialog.close()
            setSelectedId(group.id)
            focusContent()
          } catch (error) {
            toastError(error, describeError(error))
          }
        }}
      />
    ))
  }

  return (
    <Show
      when={selectedId()}
      fallback={
        <Card
          title='Groups'
          description='Share providers with several friends at once.'
          actions={
            <Button variant='contrast' icon='plus' onClick={openCreate}>
              Create group
            </Button>
          }
        >
          <PagedSection
            query={groups}
            loadingLabel='Loading groups…'
            errorTitle="Couldn't load groups."
            empty={
              <EmptyState
                icon='workspace'
                title='No groups yet'
                description='Create a group, then add friends as members.'
              />
            }
          >
            {(items) => (
              <RowList label='Groups'>
                <For each={items()}>
                  {(group) => (
                    <ListRow
                      title={group.name}
                      meta={
                        <>
                          {memberCount(group.member_count)}
                          {group.description && (
                            <>
                              {' · '}
                              <bdi>{group.description}</bdi>
                            </>
                          )}
                        </>
                      }
                      status={
                        <span>
                          <span class='sr-only'>Your role </span>
                          <RoleBadge role={group.my_role} />
                        </span>
                      }
                      action={
                        <Button
                          variant='outline'
                          aria-label={`Open ${isolate(group.name)}`}
                          onClick={() => setSelectedId(group.id)}
                        >
                          Open
                        </Button>
                      }
                    />
                  )}
                </For>
              </RowList>
            )}
          </PagedSection>
        </Card>
      }
    >
      {(groupId) => (
        <GroupDetail
          groupId={groupId()}
          onBack={() => setSelectedId(undefined)}
        />
      )}
    </Show>
  )
}
