import { For, Match, Show, Switch, createSignal } from 'solid-js'
import type { components } from '@token-splitwise/sdk'
import { confirm } from '@/components/confirm'
import { DateOnly } from '@/components/date-time'
import { dotted } from '@/components/dotted'
import { showDialog } from '@/components/focus'
import { ListRow, RowList } from '@/components/list-row'
import { Money } from '@/components/money'
import { PagedSection } from '@/components/paged-section'
import {
  StatusBadge,
  type StatusDisplay,
  shareStatuses,
} from '@/components/share-status'
import { EmptyState, ErrorState, LoadingState } from '@/components/states'
import { useMe } from '@/hooks/use-me'
import { useFriendOptions } from '@/hooks/use-options'
import { isStatus } from '@/lib/api'
import { describeError, errorMessage, toastError } from '@/lib/errors'
import { formatPeriod, isolate, signOf } from '@/lib/format'
import { notify } from '@/lib/notify'
import { pagedItems } from '@/lib/paging'
import { Button } from '@/vendor/opencode-ui/src/actions/button/button'
import { useDialog } from '@/vendor/opencode-ui/src/context/dialog'
import { Select } from '@/vendor/opencode-ui/src/forms/select/select'
import { GroupFormDialog, RoleBadge } from './group-parts'
import { Card, focusContent } from './parts'
import {
  type Group,
  type GroupMember,
  useAddGroupMember,
  useBalances,
  useGroup,
  useGroupBorrowable,
  useGroupMembers,
  useRemoveGroupMember,
  useUpdateGroup,
} from './queries'

const canManage = (group: Group) =>
  group.my_role === 'owner' || group.my_role === 'admin'

// Offer only what the server allows: the owner may remove anyone else, an
// admin only a plain member (otherwise 403), and the owner cannot leave (409).
function memberAction(group: Group, member: GroupMember, meId: string) {
  if (member.user.id === meId) return group.my_role === 'owner' ? null : 'leave'
  if (group.my_role === 'owner') return 'remove'
  if (group.my_role === 'admin' && member.role === 'member') return 'remove'
  return null
}

function AddMemberForm(props: { groupId: string; memberIds: Set<string> }) {
  const friends = useFriendOptions()
  const addMember = useAddGroupMember(() => props.groupId)
  const [userId, setUserId] = createSignal('')
  // Kobalte treats an undefined value as uncontrolled and keeps showing the
  // last choice, so clearing the select remounts it.
  const [generation, setGeneration] = createSignal(0)
  const [error, setError] = createSignal<string>()
  const candidates = () =>
    (friends.data ?? [])
      .map((friend) => friend.user)
      .filter((user) => !props.memberIds.has(user.id))
  const placeholder = () =>
    friends.isPending
      ? 'Loading friends…'
      : friends.isError
        ? "Couldn't load friends"
        : candidates().length === 0
          ? 'No friends left to add'
          : 'Choose a friend'

  async function submit(event: SubmitEvent) {
    event.preventDefault()
    if (addMember.isPending) return
    const id = userId()
    if (!id) {
      setError('Choose a friend to add.')
      return
    }
    setError(undefined)
    const name = candidates().find((user) => user.id === id)?.display_name
    try {
      await addMember.mutateAsync(id)
      notify({
        variant: 'success',
        title: `Added ${name ? isolate(name) : 'member'}.`,
      })
      setUserId('')
      setGeneration((n) => n + 1)
    } catch (failure) {
      if (isStatus(failure, 409)) {
        setError(`${isolate(name ?? '')} is already a member.`)
      } else if (isStatus(failure, 404)) {
        setError(
          `${isolate(name ?? '')} is no longer your friend, so you can't add them.`
        )
      } else {
        toastError(failure, describeError(failure))
      }
    }
  }

  return (
    <form
      noValidate
      class='flex flex-col gap-2 sm:flex-row sm:items-start'
      onSubmit={(event) => void submit(event)}
    >
      <div class='flex min-w-0 flex-1 flex-col gap-2'>
        <Show when={generation() + 1} keyed>
          {(_generation) => (
            <Select
              aria-label='Friend to add'
              appearance='large'
              class='w-full!'
              placeholder={placeholder()}
              disabled={candidates().length === 0}
              invalid={!!error()}
              options={candidates()}
              current={candidates().find((user) => user.id === userId())}
              value={(user) => user.id}
              label={(user) =>
                `${isolate(user.display_name)} (@${user.handle})`
              }
              onSelect={(user) => {
                setUserId(user?.id ?? '')
                setError(undefined)
              }}
            />
          )}
        </Show>
        <Show when={error()}>
          <p role='alert' class='text-[12px] text-v2-state-fg-danger'>
            {error()}
          </p>
        </Show>
      </div>
      <Button
        type='submit'
        size='large'
        icon={addMember.isPending ? undefined : 'plus'}
        variant={addMember.isPending ? 'loading' : 'contrast'}
        disabled={candidates().length === 0}
        aria-disabled={addMember.isPending}
      >
        Add member
      </Button>
    </form>
  )
}

function MembersList(props: {
  group: Group
  meId: string | undefined
  onRemove: (member: GroupMember, leaving: boolean) => void
}) {
  const members = useGroupMembers(() => props.group.id)
  const memberIds = () =>
    new Set(pagedItems(members).map((member) => member.user.id))

  return (
    <div class='flex flex-col gap-4'>
      <Show when={canManage(props.group)}>
        <AddMemberForm groupId={props.group.id} memberIds={memberIds()} />
      </Show>
      <PagedSection
        query={members}
        loadingLabel='Loading members…'
        errorTitle="Couldn't load members."
        empty={<EmptyState title='No members' />}
      >
        {(items) => (
          <RowList label={`Members of ${isolate(props.group.name)}`}>
            <For each={items()}>
              {(member) => {
                const action = () =>
                  props.meId
                    ? memberAction(props.group, member, props.meId)
                    : null
                return (
                  <ListRow
                    title={member.user.display_name}
                    meta={
                      <>
                        @{member.user.handle} · Joined{' '}
                        <DateOnly value={member.joined_at} />
                      </>
                    }
                    status={
                      <span>
                        <span class='sr-only'>Role </span>
                        <RoleBadge role={member.role} />
                      </span>
                    }
                    menu={
                      action()
                        ? [
                            {
                              label:
                                action() === 'leave' ? 'Leave group' : 'Remove',
                              danger: true,
                              onSelect: () =>
                                props.onRemove(member, action() === 'leave'),
                            },
                          ]
                        : []
                    }
                  />
                )
              }}
            </For>
          </RowList>
        )}
      </PagedSection>
    </div>
  )
}

function balanceLabel(sign: -1 | 0 | 1 | null) {
  if (sign === null) return 'Balance unavailable'
  if (sign < 0) return 'You owe the group'
  return sign > 0 ? 'The group owes you' : 'Settled up'
}

function GroupBalance(props: { groupId: string }) {
  const balances = useBalances()
  const entry = () =>
    balances.data?.entries.find(
      ({ counterparty }) =>
        counterparty.type === 'group' && counterparty.id === props.groupId
    )

  return (
    <Switch>
      <Match when={balances.isPending}>
        <LoadingState />
      </Match>
      <Match when={balances.isError}>
        <ErrorState
          title="Couldn't load the balance."
          description={errorMessage(balances.error)}
          retrying={balances.isFetching}
          onRetry={() => void balances.refetch()}
        />
      </Match>
      <Match when={!entry()}>
        <p class='text-[13px] text-v2-text-text-muted'>
          No expenses in this group yet.
        </p>
      </Match>
      <Match when={entry()}>
        {(found) => (
          <div class='flex flex-col gap-1'>
            <Money
              value={found().net}
              signed
              class='text-[20px] leading-7 font-medium text-v2-text-text-base'
            />
            <p class='text-[13px] text-v2-text-text-muted'>
              {balanceLabel(signOf(found().net))}
            </p>
          </div>
        )}
      </Match>
    </Switch>
  )
}

type Borrowable = components['schemas']['Borrowable']

// The Borrow page's access rule, for the badge beside each provider.
function accessStatus(item: Borrowable): StatusDisplay {
  if (item.usable)
    return { label: 'Usable', icon: 'circle-check', tone: 'success' }
  if (item.pending_request_id)
    return { label: 'Requested', icon: 'status', tone: 'info' }
  const share = item.share
  // An ask-first share is active but unusable until a request is accepted.
  if (share?.approval_mode === 'ask' && share.status === 'active')
    return { label: 'On request', icon: 'comment', tone: 'info' }
  if (share) return shareStatuses[share.status]
  return { label: 'Not shared', icon: 'lock', tone: 'muted' }
}

function GroupProviders(props: { groupId: string }) {
  const borrowable = useGroupBorrowable(() => props.groupId)

  return (
    <PagedSection
      query={borrowable}
      loadingLabel='Loading shared providers…'
      errorTitle="Couldn't load shared providers."
      empty={<EmptyState title='Nothing is shared in this group yet.' />}
    >
      {(items) => (
        <ul class='flex flex-col divide-y divide-v2-border-border-muted'>
          <For each={items()}>
            {(item) => (
              <li class='flex flex-wrap items-center gap-x-3 gap-y-1 py-2'>
                <div class='flex min-w-40 flex-1 flex-col'>
                  <p class='text-[13px] font-medium wrap-anywhere text-v2-text-text-base'>
                    {item.provider.display_name}
                  </p>
                  <p class='text-[12px] wrap-anywhere text-v2-text-text-muted'>
                    {dotted([
                      <>
                        <bdi>{item.owner.display_name}</bdi> (@
                        {item.owner.handle})
                      </>,
                      item.share &&
                        (item.share.terms.usd_limit ? (
                          <>
                            Limit <Money value={item.share.terms.usd_limit} />
                          </>
                        ) : (
                          'No USD cap'
                        )),
                      item.share && formatPeriod(item.share.terms),
                    ])}
                  </p>
                </div>
                <StatusBadge display={accessStatus(item)} />
              </li>
            )}
          </For>
        </ul>
      )}
    </PagedSection>
  )
}

export function GroupDetail(props: { groupId: string; onBack: () => void }) {
  const dialog = useDialog()
  const group = useGroup(() => props.groupId)
  const me = useMe()
  const updateGroup = useUpdateGroup(() => props.groupId)
  const removeMember = useRemoveGroupMember(() => props.groupId)

  function edit(current: Group) {
    void showDialog(dialog, () => (
      <GroupFormDialog
        group={current}
        onSubmit={async (values) => {
          await updateGroup.mutateAsync(values)
          notify({ variant: 'success', title: 'Group saved.' })
          dialog.close()
        }}
      />
    ))
  }

  function remove(current: Group, member: GroupMember, leaving: boolean) {
    const name = member.user.display_name
    const left = confirm(dialog, {
      title: (
        <>
          {leaving ? 'Leave' : 'Remove'}{' '}
          <bdi>{leaving ? current.name : name}</bdi>?
        </>
      ),
      description: leaving ? (
        'Your shares in this group are revoked. Your balances stay.'
      ) : (
        <>
          Shares @{member.user.handle} made in <bdi>{current.name}</bdi> are
          revoked. Their balances stay.
        </>
      ),
      confirmLabel: leaving ? 'Leave group' : 'Remove member',
      danger: true,
      onConfirm: async () => {
        const result = await removeMember.mutateAsync({
          userId: member.user.id,
          leaving,
        })
        const gone = result === 'gone'
        if (leaving) {
          notify({
            variant: 'success',
            title: gone
              ? `You're no longer in ${isolate(current.name)}.`
              : `You left ${isolate(current.name)}.`,
          })
        } else {
          notify({
            variant: 'success',
            title: gone
              ? `${isolate(name)} was already removed.`
              : `Removed ${isolate(name)}.`,
          })
        }
      },
    })
    // Back to the list once the dialog has closed; the row it opened from is
    // gone, so focus goes to the page.
    if (leaving)
      void left.then((done) => {
        if (!done) return
        props.onBack()
        focusContent()
      })
  }
  return (
    <div class='flex flex-col gap-4'>
      <Button
        variant='ghost'
        icon='arrow-left'
        class='self-start rtl:[&_svg]:rotate-180'
        onClick={() => props.onBack()}
      >
        All groups
      </Button>
      <Switch>
        <Match when={group.isPending}>
          <LoadingState label='Loading group…' />
        </Match>
        <Match when={group.isError && isStatus(group.error, 404)}>
          <ErrorState title="This group doesn't exist or you're no longer a member." />
        </Match>
        <Match when={group.isError}>
          <ErrorState
            title="Couldn't load the group."
            description={describeError(group.error)}
            retrying={group.isFetching}
            onRetry={() => void group.refetch()}
          />
        </Match>
        <Match when={group.data}>
          {(current) => (
            <>
              <Card
                title={
                  <>
                    <bdi>{current().name}</bdi>
                    <RoleBadge role={current().my_role} />
                  </>
                }
                description={current().description}
                actions={
                  <Show when={canManage(current())}>
                    <Button
                      variant='outline'
                      icon='pencil-line'
                      onClick={() => edit(current())}
                    >
                      Edit group
                    </Button>
                  </Show>
                }
              >
                <MembersList
                  group={current()}
                  meId={me.data?.id}
                  onRemove={(member, leaving) =>
                    remove(current(), member, leaving)
                  }
                />
              </Card>
              <div class='grid gap-4 md:grid-cols-[minmax(0,1fr)_minmax(0,2fr)]'>
                <Card title='Group balance' level='h3'>
                  <GroupBalance groupId={props.groupId} />
                </Card>
                <Card title='Providers shared in this group' level='h3'>
                  <GroupProviders groupId={props.groupId} />
                </Card>
              </div>
            </>
          )}
        </Match>
      </Switch>
    </div>
  )
}
