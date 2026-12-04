import { Suspense, lazy, useState } from 'react'
import { ArrowLeft, Pencil } from 'lucide-react'
import { toast } from 'sonner'
import { isStatus } from '@/lib/api'
import { useMe } from '@/hooks/use-me'
import { Button } from '@/components/ui/button'
import { Card, CardContent, CardHeader, CardTitle } from '@/components/ui/card'
import { Skeleton } from '@/components/ui/skeleton'
import { ConfirmDialog } from '@/components/confirm-dialog'
import { DateOnly } from '@/components/date-time'
import { ListRow, RowList } from '@/components/list-row'
import { PagedSection, toastError } from '@/components/paged-section'
import { EmptyState } from '@/components/states/empty-state'
import { ErrorState } from '@/components/states/error-state'
import { LoadingState } from '@/components/states/loading-state'
import {
  type Group,
  type GroupMember,
  useGroup,
  useGroupMembers,
  useRemoveGroupMember,
  useUpdateGroup,
} from '../queries'
import { describeError } from '../utils'
import { GroupSummary } from './group-summary'
import { RoleBadge } from './role-badge'

const AddMemberForm = lazy(() =>
  import('./add-member-form').then((m) => ({ default: m.AddMemberForm }))
)
const GroupFormDialog = lazy(() =>
  import('./group-form-dialog').then((m) => ({ default: m.GroupFormDialog }))
)

type GroupDialog =
  { type: 'edit' } | { type: 'remove'; member: GroupMember; leaving: boolean }

const canManage = (group: Group) =>
  group.my_role === 'owner' || group.my_role === 'admin'

// The contract lets owners and admins remove members and other members leave.
// The owner cannot leave their own group (409 conflict) and ownership cannot
// be transferred, so the UI never offers leaving or removing an owner.
function memberAction(group: Group, member: GroupMember, meId: string) {
  if (member.user.id === meId) return group.my_role === 'owner' ? null : 'leave'
  if (canManage(group) && member.role !== 'owner') return 'remove'
  return null
}

function MembersList({
  group,
  meId,
  onRemove,
}: {
  group: Group
  meId: string | undefined
  onRemove: (member: GroupMember, leaving: boolean) => void
}) {
  const members = useGroupMembers(group.id)
  const loaded = members.data?.pages.flatMap((page) => page.items) ?? []

  return (
    <div className='flex flex-col gap-4'>
      {canManage(group) && (
        <Suspense fallback={<Skeleton className='h-8' />}>
          <AddMemberForm
            groupId={group.id}
            memberIds={new Set(loaded.map((member) => member.user.id))}
          />
        </Suspense>
      )}
      <PagedSection
        query={members}
        loadingLabel='Loading members…'
        errorTitle="Couldn't load members."
        empty={<EmptyState title='No members' />}
      >
        {(items) => (
          <RowList label={`Members of ${group.name}`}>
            {items.map((member) => {
              const action = meId && memberAction(group, member, meId)
              return (
                <ListRow
                  key={member.user.id}
                  title={member.user.display_name}
                  meta={
                    <>
                      @{member.user.handle} · Joined{' '}
                      <DateOnly value={member.joined_at} />
                    </>
                  }
                  status={
                    <span>
                      <span className='sr-only'>Role </span>
                      <RoleBadge role={member.role} />
                    </span>
                  }
                  menu={
                    action
                      ? [
                          {
                            label:
                              action === 'leave' ? 'Leave group' : 'Remove',
                            destructive: true,
                            onSelect: () =>
                              onRemove(member, action === 'leave'),
                          },
                        ]
                      : []
                  }
                />
              )
            })}
          </RowList>
        )}
      </PagedSection>
    </div>
  )
}

export function GroupDetail({
  groupId,
  onBack,
}: {
  groupId: string
  onBack: () => void
}) {
  const group = useGroup(groupId)
  const meId = useMe().data?.id
  const updateGroup = useUpdateGroup(groupId)
  const removeMember = useRemoveGroupMember(groupId)
  const [dialog, setDialog] = useState<GroupDialog | null>(null)

  const backButton = (
    <Button variant='ghost' size='sm' className='self-start' onClick={onBack}>
      <ArrowLeft aria-hidden className='rtl:rotate-180' />
      All groups
    </Button>
  )

  if (group.isPending) {
    return (
      <div className='flex flex-col gap-4'>
        {backButton}
        <LoadingState label='Loading group…' />
      </div>
    )
  }
  if (group.isError) {
    const gone = isStatus(group.error, 404)
    return (
      <div className='flex flex-col gap-4'>
        {backButton}
        {gone ? (
          <ErrorState title="This group doesn't exist or you're no longer a member." />
        ) : (
          <ErrorState
            title="Couldn't load the group."
            description={describeError(group.error)}
            onRetry={() => void group.refetch()}
          />
        )}
      </div>
    )
  }

  const current = group.data

  return (
    <div className='flex flex-col gap-4'>
      {backButton}
      <Card>
        <CardHeader className='flex flex-wrap items-start justify-between gap-2'>
          <div className='grid gap-1.5'>
            <CardTitle className='flex flex-wrap items-center gap-2'>
              <h2 className='wrap-anywhere'>{current.name}</h2>
              <RoleBadge role={current.my_role} />
            </CardTitle>
            {current.description && (
              <p className='text-sm text-muted-foreground'>
                {current.description}
              </p>
            )}
          </div>
          {canManage(current) && (
            <Button
              variant='outline'
              onClick={() => setDialog({ type: 'edit' })}
            >
              <Pencil aria-hidden />
              Edit group
            </Button>
          )}
        </CardHeader>
        <CardContent>
          <MembersList
            group={current}
            meId={meId}
            onRemove={(member, leaving) =>
              setDialog({ type: 'remove', member, leaving })
            }
          />
        </CardContent>
      </Card>

      <GroupSummary groupId={groupId} />

      {dialog?.type === 'edit' && (
        <Suspense fallback={null}>
          <GroupFormDialog
            group={current}
            onOpenChange={(open) => !open && setDialog(null)}
            onSubmit={async (values) => {
              try {
                await updateGroup.mutateAsync(values)
                toast.success('Group saved.')
                setDialog(null)
              } catch (error) {
                toastError(error, describeError(error))
              }
            }}
          />
        </Suspense>
      )}
      {dialog?.type === 'remove' && (
        <ConfirmDialog
          open
          onOpenChange={(open) => !open && setDialog(null)}
          title={
            dialog.leaving
              ? `Leave ${current.name}?`
              : `Remove ${dialog.member.user.display_name}?`
          }
          description={
            dialog.leaving
              ? 'Your shares in this group are revoked. Your balances stay.'
              : `Shares @${dialog.member.user.handle} made in ${current.name} are revoked. Their balances stay.`
          }
          confirmLabel={dialog.leaving ? 'Leave group' : 'Remove member'}
          destructive
          onConfirm={async () => {
            const result = await removeMember.mutateAsync({
              userId: dialog.member.user.id,
              leaving: dialog.leaving,
            })
            const gone = result === 'gone'
            const name = dialog.member.user.display_name
            if (dialog.leaving) {
              toast.success(
                gone
                  ? `You're no longer in ${current.name}.`
                  : `You left ${current.name}.`
              )
              onBack()
            } else {
              toast.success(
                gone ? `${name} was already removed.` : `Removed ${name}.`
              )
            }
          }}
        />
      )}
    </div>
  )
}
