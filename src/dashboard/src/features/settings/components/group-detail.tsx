import { useState } from 'react'
import { zodResolver } from '@hookform/resolvers/zod'
import { ArrowLeft, LoaderCircle, Pencil, UserPlus } from 'lucide-react'
import { useForm } from 'react-hook-form'
import { toast } from 'sonner'
import { z } from '@/lib/zod'
import { useMe } from '@/hooks/use-me'
import { useFriendOptions } from '@/hooks/use-options'
import { Button } from '@/components/ui/button'
import { Card, CardContent, CardHeader, CardTitle } from '@/components/ui/card'
import {
  Form,
  FormControl,
  FormField,
  FormItem,
  FormLabel,
  FormMessage,
} from '@/components/ui/form'
import { NativeSelect } from '@/components/ui/native-select'
import {
  Table,
  TableBody,
  TableCaption,
  TableCell,
  TableHead,
  TableHeader,
  TableRow,
} from '@/components/ui/table'
import { ConfirmDialog } from '@/components/confirm-dialog'
import { DateOnly } from '@/components/date-time'
import { PagedSection } from '@/components/paged-section'
import { EmptyState } from '@/components/states/empty-state'
import { ErrorState } from '@/components/states/error-state'
import { LoadingState } from '@/components/states/loading-state'
import {
  type Group,
  type GroupMember,
  useAddGroupMember,
  useGroup,
  useGroupMembers,
  useRemoveGroupMember,
  useUpdateGroup,
} from '../queries'
import { describeError, isStatus } from '../utils'
import { GroupFormDialog } from './group-form-dialog'
import { RoleBadge } from './role-badge'

type GroupDialog =
  { type: 'edit' } | { type: 'remove'; member: GroupMember; leaving: boolean }

const canManage = (group: Group) =>
  group.my_role === 'owner' || group.my_role === 'admin'

// The contract lets owners and admins remove members and anyone leave. It is
// silent on removing an owner, so the UI never offers it; the server decides.
function memberAction(group: Group, member: GroupMember, meId: string) {
  if (member.user.id === meId) return group.my_role === 'owner' ? null : 'leave'
  if (canManage(group) && member.role !== 'owner') return 'remove'
  return null
}

const addMemberSchema = z.object({
  userId: z.string().min(1, 'Choose a friend to add.'),
})
type AddMemberForm = z.infer<typeof addMemberSchema>

function AddMemberForm({
  groupId,
  memberIds,
}: {
  groupId: string
  memberIds: Set<string>
}) {
  const friends = useFriendOptions()
  const addMember = useAddGroupMember(groupId)
  const form = useForm<AddMemberForm>({
    resolver: zodResolver(addMemberSchema),
    defaultValues: { userId: '' },
  })
  const candidates = (friends.data ?? [])
    .map((friend) => friend.user)
    .filter((user) => !memberIds.has(user.id))

  const onSubmit = async ({ userId }: AddMemberForm) => {
    const name = candidates.find((user) => user.id === userId)?.display_name
    try {
      await addMember.mutateAsync(userId)
      toast.success(`Added ${name ?? 'member'}.`)
      form.reset()
    } catch (error) {
      if (isStatus(error, 409)) {
        form.setError('userId', { message: `${name} is already a member.` })
      } else {
        toast.error(describeError(error))
      }
    }
  }

  const placeholder = friends.isPending
    ? 'Loading friends…'
    : friends.isError
      ? "Couldn't load friends"
      : candidates.length === 0
        ? 'No friends left to add'
        : 'Choose a friend'

  return (
    <Form {...form}>
      <form
        onSubmit={form.handleSubmit(onSubmit)}
        className='flex flex-col gap-2 sm:flex-row sm:items-start'
      >
        <FormField
          control={form.control}
          name='userId'
          render={({ field }) => (
            <FormItem className='flex-1'>
              <FormLabel className='sr-only'>Friend to add</FormLabel>
              <FormControl>
                <NativeSelect disabled={candidates.length === 0} {...field}>
                  <option value=''>{placeholder}</option>
                  {candidates.map((user) => (
                    <option key={user.id} value={user.id}>
                      {user.display_name} (@{user.handle})
                    </option>
                  ))}
                </NativeSelect>
              </FormControl>
              <FormMessage />
            </FormItem>
          )}
        />
        <Button
          type='submit'
          disabled={addMember.isPending || candidates.length === 0}
        >
          {addMember.isPending ? (
            <LoaderCircle aria-hidden className='animate-spin' />
          ) : (
            <UserPlus aria-hidden />
          )}
          Add member
        </Button>
      </form>
    </Form>
  )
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
        <AddMemberForm
          groupId={group.id}
          memberIds={new Set(loaded.map((member) => member.user.id))}
        />
      )}
      <PagedSection
        query={members}
        loadingLabel='Loading members…'
        errorTitle="Couldn't load members."
        empty={<EmptyState title='No members' />}
      >
        {(items) => (
          <Table>
            <TableCaption className='sr-only'>
              Members of {group.name}
            </TableCaption>
            <TableHeader>
              <TableRow>
                <TableHead>Member</TableHead>
                <TableHead>Role</TableHead>
                <TableHead>Joined</TableHead>
                <TableHead className='text-end'>
                  <span className='sr-only'>Actions</span>
                </TableHead>
              </TableRow>
            </TableHeader>
            <TableBody>
              {items.map((member) => {
                const action = meId && memberAction(group, member, meId)
                return (
                  <TableRow key={member.user.id}>
                    <TableCell>
                      <p className='font-medium'>{member.user.display_name}</p>
                      <p className='text-muted-foreground'>
                        @{member.user.handle}
                      </p>
                    </TableCell>
                    <TableCell>
                      <RoleBadge role={member.role} />
                    </TableCell>
                    <TableCell>
                      <DateOnly value={member.joined_at} />
                    </TableCell>
                    <TableCell className='text-end'>
                      {action && (
                        <Button
                          variant='outline'
                          size='sm'
                          aria-label={
                            action === 'leave'
                              ? `Leave ${group.name}`
                              : `Remove ${member.user.display_name}`
                          }
                          onClick={() => onRemove(member, action === 'leave')}
                        >
                          {action === 'leave' ? 'Leave' : 'Remove'}
                        </Button>
                      )}
                    </TableCell>
                  </TableRow>
                )
              })}
            </TableBody>
          </Table>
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
    return (
      <div className='flex flex-col gap-4'>
        {backButton}
        <ErrorState
          title={
            isStatus(group.error, 404)
              ? "This group doesn't exist or you're no longer a member."
              : "Couldn't load the group."
          }
          description={describeError(group.error)}
          onRetry={() => void group.refetch()}
        />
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
              <h2>{current.name}</h2>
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

      {dialog?.type === 'edit' && (
        <GroupFormDialog
          group={current}
          onOpenChange={(open) => !open && setDialog(null)}
          onSubmit={async (values) => {
            try {
              await updateGroup.mutateAsync(values)
              toast.success('Group saved.')
              setDialog(null)
            } catch (error) {
              toast.error(describeError(error))
            }
          }}
        />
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
            await removeMember.mutateAsync({
              userId: dialog.member.user.id,
              leaving: dialog.leaving,
            })
            if (dialog.leaving) {
              toast.success(`You left ${current.name}.`)
              onBack()
            } else {
              toast.success(`Removed ${dialog.member.user.display_name}.`)
            }
          }}
        />
      )}
    </div>
  )
}
