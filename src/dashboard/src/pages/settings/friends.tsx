import { For, Show, createUniqueId } from 'solid-js'
import { confirm } from '@/components/confirm'
import { DateOnly } from '@/components/date-time'
import { ListRow, RowList } from '@/components/list-row'
import { Money } from '@/components/money'
import { PagedSection } from '@/components/paged-section'
import { EmptyState } from '@/components/states'
import { createAuthForm } from '@/features/auth/auth-form'
import { useMe } from '@/hooks/use-me'
import { isStatus } from '@/lib/api'
import { describeError, toastError } from '@/lib/errors'
import { isolate } from '@/lib/format'
import { notify } from '@/lib/notify'
import { z } from '@/lib/zod'
import { Button } from '@/vendor/opencode-ui/src/actions/button/button'
import { useDialog } from '@/vendor/opencode-ui/src/context/dialog'
import { TextInput } from '@/vendor/opencode-ui/src/forms/text-input/text-input'
import { Card, validateWith } from './parts'
import {
  type Friend,
  type FriendRequest,
  useFriendRequests,
  useFriends,
  useRemoveFriend,
  useRespondFriendRequest,
  useSendFriendRequest,
} from './queries'

const handleSchema = z.object({
  handle: z
    .string()
    .trim()
    .regex(
      /^[a-z0-9_]{3,32}$/,
      'Handle is 3 to 32 lowercase letters, digits or underscores.'
    ),
})

function SendFriendRequestForm() {
  const me = useMe()
  const sendRequest = useSendFriendRequest()
  const form = createAuthForm<'handle'>(
    { handle: '' },
    validateWith(handleSchema)
  )
  const errorId = createUniqueId()

  const submit = form.onSubmit(async (values) => {
    const handle = values.handle.trim()
    if (handle === me.data?.handle) {
      form.setFieldErrors({ handle: "That's your own handle." })
      return
    }
    try {
      await sendRequest.mutateAsync(handle)
      notify({
        variant: 'success',
        title: `Friend request sent to @${handle}.`,
      })
      form.set('handle', '')
      form.setFieldErrors({})
    } catch (error) {
      if (isStatus(error, 404)) {
        form.setFieldErrors({ handle: `No user has the handle @${handle}.` })
      } else if (isStatus(error, 409)) {
        form.setFieldErrors({
          handle: `You're already friends with @${handle} or a request is pending.`,
        })
      } else {
        toastError(error, describeError(error))
      }
    }
  })

  return (
    <form
      noValidate
      class='flex flex-col gap-2 sm:flex-row sm:items-start'
      onSubmit={(event) =>
        form.submitting() ? event.preventDefault() : void submit(event)
      }
    >
      <div class='flex min-w-0 flex-1 flex-col gap-2'>
        <TextInput
          appearance='large'
          aria-label="Friend's handle"
          placeholder='Their handle, e.g. ana_b'
          autocomplete='off'
          autocapitalize='none'
          spellcheck={false}
          value={form.values.handle}
          onInput={(event) => form.set('handle', event.currentTarget.value)}
          invalid={!!form.errors().handle}
          aria-describedby={form.errors().handle ? errorId : undefined}
        />
        <Show when={form.errors().handle}>
          <p id={errorId} class='text-[12px] text-v2-state-fg-danger'>
            {form.errors().handle}
          </p>
        </Show>
      </div>
      <Button
        type='submit'
        size='large'
        icon={form.submitting() ? undefined : 'outline-arrow-right'}
        variant={form.submitting() ? 'loading' : 'contrast'}
        aria-disabled={form.submitting()}
      >
        Send request
      </Button>
    </form>
  )
}

function IncomingRequestRow(props: { request: FriendRequest }) {
  const respond = useRespondFriendRequest()
  const name = () => props.request.from.display_name

  async function decide(decision: 'accept' | 'decline') {
    try {
      await respond.mutateAsync({ requestId: props.request.id, decision })
      notify({
        variant: 'success',
        title:
          decision === 'accept'
            ? `You and ${isolate(name())} are now friends.`
            : `Declined ${isolate(name())}'s request.`,
      })
    } catch (error) {
      toastError(error, describeError(error))
    }
  }

  return (
    <ListRow
      title={name()}
      meta={
        <>
          @{props.request.from.handle} ·{' '}
          <DateOnly value={props.request.created_at} />
        </>
      }
      action={
        <Button
          variant='contrast'
          disabled={respond.isPending}
          aria-label={`Accept ${isolate(name())}'s request`}
          onClick={() => void decide('accept')}
        >
          Accept
        </Button>
      }
      menu={[
        {
          label: 'Decline',
          disabled: respond.isPending,
          onSelect: () => void decide('decline'),
        },
      ]}
    />
  )
}

function RequestList(props: { direction: 'incoming' | 'outgoing' }) {
  const requests = useFriendRequests(props.direction)
  const incoming = props.direction === 'incoming'

  return (
    <PagedSection
      query={requests}
      loadingLabel={`Loading ${props.direction} requests…`}
      errorTitle={`Couldn't load ${props.direction} requests.`}
      empty={
        <EmptyState
          icon='archive'
          title={incoming ? 'No incoming requests' : 'No sent requests'}
          description={
            incoming
              ? 'Requests from other people appear here.'
              : 'Requests you send stay here until they answer.'
          }
        />
      }
    >
      {(items) => (
        <RowList label={incoming ? 'Incoming requests' : 'Sent requests'}>
          <For each={items()}>
            {(request) =>
              incoming ? (
                <IncomingRequestRow request={request} />
              ) : (
                <ListRow
                  title={request.to.display_name}
                  meta={
                    <>
                      @{request.to.handle} ·{' '}
                      <DateOnly value={request.created_at} />
                    </>
                  }
                  status={
                    <span class='text-[12px] text-v2-text-text-muted'>
                      Waiting for a reply
                    </span>
                  }
                />
              )
            }
          </For>
        </RowList>
      )}
    </PagedSection>
  )
}

function RequestSection(props: {
  title: string
  direction: 'incoming' | 'outgoing'
}) {
  const headingId = createUniqueId()
  return (
    <section aria-labelledby={headingId} class='flex flex-col gap-2'>
      <h3 id={headingId} class='text-[13px] font-medium text-v2-text-text-base'>
        {props.title}
      </h3>
      <RequestList direction={props.direction} />
    </section>
  )
}

export function FriendRequests() {
  return (
    <Card title='Friend requests'>
      <SendFriendRequestForm />
      <RequestSection title='Incoming' direction='incoming' />
      <RequestSection title='Sent' direction='outgoing' />
    </Card>
  )
}

export function FriendsList() {
  const dialog = useDialog()
  const friends = useFriends()
  const removeFriend = useRemoveFriend()

  function remove(friend: Friend) {
    const name = friend.user.display_name
    void confirm(dialog, {
      title: (
        <>
          Remove <bdi>{name}</bdi>?
        </>
      ),
      description: `This revokes direct shares between you and @${friend.user.handle} in both directions. Your balance with them stays.`,
      confirmLabel: 'Remove friend',
      danger: true,
      onConfirm: async () => {
        const result = await removeFriend.mutateAsync(friend.user.id)
        notify({
          variant: 'success',
          title:
            result === 'gone'
              ? `${isolate(name)} was already removed.`
              : `Removed ${isolate(name)}.`,
        })
      },
    })
  }

  return (
    <Card title='Friends' description='A positive balance means they owe you.'>
      <PagedSection
        query={friends}
        loadingLabel='Loading friends…'
        errorTitle="Couldn't load friends."
        empty={
          <EmptyState
            icon='share'
            title='No friends yet'
            description='Send a request by handle. Once accepted, you can share providers directly.'
          />
        }
      >
        {(items) => (
          <RowList label='Friends'>
            <For each={items()}>
              {(friend) => (
                <ListRow
                  title={friend.user.display_name}
                  meta={
                    <>
                      @{friend.user.handle} · Since{' '}
                      <DateOnly value={friend.since} />
                    </>
                  }
                  status={
                    <span>
                      <span class='sr-only'>Balance </span>
                      <Money value={friend.net} signed />
                    </span>
                  }
                  menu={[
                    {
                      label: 'Remove',
                      danger: true,
                      onSelect: () => remove(friend),
                    },
                  ]}
                />
              )}
            </For>
          </RowList>
        )}
      </PagedSection>
    </Card>
  )
}
