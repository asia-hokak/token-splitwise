import { Suspense, lazy, useState } from 'react'
import { Plus, UsersRound } from 'lucide-react'
import { toast } from 'sonner'
import { Button } from '@/components/ui/button'
import { Card, CardContent, CardHeader, CardTitle } from '@/components/ui/card'
import { ListRow, RowList } from '@/components/list-row'
import { PagedSection, toastError } from '@/components/paged-section'
import { EmptyState } from '@/components/states/empty-state'
import { useCreateGroup, useGroups } from '../queries'
import { describeError } from '../utils'
import { GroupDetail } from './group-detail'
import { RoleBadge } from './role-badge'

const GroupFormDialog = lazy(() =>
  import('./group-form-dialog').then((m) => ({ default: m.GroupFormDialog }))
)

export function GroupsSection() {
  const groups = useGroups()
  const createGroup = useCreateGroup()
  const [creating, setCreating] = useState(false)
  const [selectedId, setSelectedId] = useState<string | null>(null)

  if (selectedId) {
    return (
      <GroupDetail groupId={selectedId} onBack={() => setSelectedId(null)} />
    )
  }

  return (
    <Card>
      <CardHeader className='flex flex-wrap items-center justify-between gap-2'>
        <div className='grid gap-1.5'>
          <CardTitle>
            <h2>Groups</h2>
          </CardTitle>
          <p className='text-sm text-muted-foreground'>
            Share providers with several friends at once.
          </p>
        </div>
        <Button onClick={() => setCreating(true)}>
          <Plus aria-hidden />
          Create group
        </Button>
      </CardHeader>
      <CardContent>
        <PagedSection
          query={groups}
          loadingLabel='Loading groups…'
          errorTitle="Couldn't load groups."
          empty={
            <EmptyState
              icon={UsersRound}
              title='No groups yet'
              description='Create a group, then add friends as members.'
            />
          }
        >
          {(items) => (
            <RowList label='Groups'>
              {items.map((group) => (
                <ListRow
                  key={group.id}
                  title={group.name}
                  meta={
                    <>
                      {group.member_count === 1
                        ? '1 member'
                        : `${group.member_count} members`}
                      {group.description && ` · ${group.description}`}
                    </>
                  }
                  status={
                    <span>
                      <span className='sr-only'>Your role </span>
                      <RoleBadge role={group.my_role} />
                    </span>
                  }
                  action={
                    <Button
                      variant='outline'
                      size='sm'
                      aria-label={`Open ${group.name}`}
                      onClick={() => setSelectedId(group.id)}
                    >
                      Open
                    </Button>
                  }
                />
              ))}
            </RowList>
          )}
        </PagedSection>
      </CardContent>

      {creating && (
        <Suspense fallback={null}>
          <GroupFormDialog
            onOpenChange={setCreating}
            onSubmit={async (values) => {
              try {
                const group = await createGroup.mutateAsync(
                  values.description ? values : { name: values.name }
                )
                toast.success(`Created ${group.name}.`)
                setCreating(false)
                setSelectedId(group.id)
              } catch (error) {
                toastError(error, describeError(error))
              }
            }}
          />
        </Suspense>
      )}
    </Card>
  )
}
