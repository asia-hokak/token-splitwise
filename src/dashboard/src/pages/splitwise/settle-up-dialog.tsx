import {
  type JSX,
  Show,
  createEffect,
  createMemo,
  createSignal,
  createUniqueId,
  on,
} from 'solid-js'
import { ApiError, parsePositiveAmount } from '@token-splitwise/sdk'
import { showDialog } from '@/components/focus'
import { TextField } from '@/components/text-field'
import { useIdempotencyKey } from '@/hooks/use-idempotency-key'
import { useMe } from '@/hooks/use-me'
import {
  useFriendOptions,
  useGroupMemberOptions,
  useGroupOptions,
} from '@/hooks/use-options'
import { isStatus } from '@/lib/api'
import { errorMessage } from '@/lib/errors'
import { isolate } from '@/lib/format'
import { notify } from '@/lib/notify'
import { z } from '@/lib/zod'
import { Button } from '@/vendor/opencode-ui/src/actions/button/button'
import { useDialog } from '@/vendor/opencode-ui/src/context/dialog'
import { Select } from '@/vendor/opencode-ui/src/forms/select/select'
import {
  DialogBody,
  DialogFooter,
} from '@/vendor/opencode-ui/src/overlays/dialog/dialog'
import { GuardedDialog } from './guarded-dialog'
import {
  type SettlementCreate,
  type UserRef,
  useCreateSettlement,
} from './queries'

export type SettleUpDefaults = {
  toUserId?: string
  // Names a payee who may be missing from the options, such as an ex-friend
  // you still have a balance with.
  toUserName?: string
  groupId?: string
  amount?: string
}

export function useSettleUp() {
  const dialog = useDialog()
  return (defaults: SettleUpDefaults) =>
    void showDialog(dialog, () => <SettleUpDialog defaults={defaults} />)
}

function isRequestAmount(text: string) {
  try {
    parsePositiveAmount(text)
    return true
  } catch {
    return false
  }
}

function amountProblem(text: string): string | null {
  if (text === '') return 'Amount is required.'
  if (isRequestAmount(text)) return null
  if (/^-|^0+(\.0+)?$/.test(text)) return 'Amount must be greater than zero.'
  return 'Enter an amount in US dollars, such as 12.50, with at most 9 digits on each side of the point.'
}

const formSchema = z.object({
  toUserId: z.string().min(1, 'Choose who you paid.'),
  groupId: z.string(),
  amount: z
    .string()
    .trim()
    .superRefine((value, ctx) => {
      const problem = amountProblem(value)
      if (problem) ctx.addIssue({ code: 'custom', message: problem })
    }),
  note: z.string().trim().max(200, 'Note must be 200 characters or fewer.'),
})
type Field = keyof z.infer<typeof formSchema>
type Values = Record<Field, string>
type Errors = Partial<Record<Field, string>>

const formFieldFor = new Map<string, Field>([
  ['to_user_id', 'toUserId'],
  ['group_id', 'groupId'],
  ['amount', 'amount'],
  ['note', 'note'],
])

type Option = { id: string; label: string }

function validate(values: Values): Errors {
  const result = formSchema.safeParse(values)
  const errors: Errors = {}
  if (result.success) return errors
  for (const issue of result.error.issues) {
    // A flat object schema: every issue's path starts with one of its keys.
    const field = issue.path[0] as Field
    errors[field] ??= issue.message
  }
  return errors
}

function SelectField(props: {
  label: string
  options: Option[]
  value: string
  onValue: (value: string) => void
  placeholder?: string
  disabled?: boolean
  error?: string
  description?: JSX.Element
}) {
  const id = createUniqueId()
  // The vendored Select names its trigger only by aria-labelledby, so the
  // help and the error join its name rather than a description.
  const labelledBy = () =>
    [
      `${id}-label`,
      props.description && `${id}-description`,
      props.error && `${id}-error`,
    ]
      .filter(Boolean)
      .join(' ')
  return (
    <div class='flex flex-col gap-2'>
      <span
        id={`${id}-label`}
        class='text-[13px] leading-4 font-medium text-v2-text-text-base'
      >
        {props.label}
      </span>
      <Select
        aria-labelledby={labelledBy()}
        appearance='large'
        sameWidth
        placement='bottom-start'
        options={props.options}
        current={props.options.find((option) => option.id === props.value)}
        // Kobalte shows the placeholder for the key '' ("No group").
        value={(option) => option.id || 'none'}
        label={(option) => option.label}
        placeholder={props.placeholder}
        disabled={props.disabled}
        invalid={!!props.error}
        onSelect={(option) => option && props.onValue(option.id)}
      />
      <Show when={props.description}>
        <div
          id={`${id}-description`}
          class='text-[12px] leading-4 text-v2-text-text-muted'
        >
          {props.description}
        </div>
      </Show>
      <Show when={props.error}>
        <p
          id={`${id}-error`}
          class='text-[12px] leading-4 text-v2-state-fg-danger'
        >
          {props.error}
        </p>
      </Show>
    </div>
  )
}

function SettleUpDialog(props: { defaults: SettleUpDefaults }) {
  const dialog = useDialog()
  const me = useMe()
  const friends = useFriendOptions()
  const groups = useGroupOptions()
  const createSettlement = useCreateSettlement()
  const idempotencyKey = useIdempotencyKey()
  const [values, setValues] = createSignal<Values>({
    toUserId: props.defaults.toUserId ?? '',
    groupId: props.defaults.groupId ?? '',
    amount: props.defaults.amount ?? '',
    note: '',
  })
  const [errors, setErrors] = createSignal<Errors>({})
  const [rootError, setRootError] = createSignal<string>()
  const [submitted, setSubmitted] = createSignal(false)

  const set = (field: Field, value: string) => {
    setValues((current) => ({ ...current, [field]: value }))
    if (submitted()) setErrors(validate(values()))
  }

  // With a group chosen you may pay any other member of it; without one, a
  // friend.
  const groupId = () => values().groupId
  const members = useGroupMemberOptions(groupId)
  const scope = () => (groupId() ? members : friends)
  const people = createMemo(() =>
    scope()
      .data?.map(({ user }) => user)
      .filter(({ id }) => id !== me.data?.id)
  )
  // An ex-friend you still owe is in neither list but may still be paid.
  const preset = createMemo(() => {
    const id = props.defaults.toUserId
    const isPreset = ({ user }: { user: UserRef }) => user.id === id
    if (!id || scope().data?.some(isPreset) || friends.data?.some(isPreset))
      return null
    return { id, label: props.defaults.toUserName ?? 'this person' }
  })

  // Once the new group's members are known, drop a payee outside it. The
  // preset ex-friend stays payable when no group is chosen.
  let checkedGroup = groupId()
  createEffect(
    on([groupId, people], ([group, list]) => {
      if (!list || checkedGroup === group) return
      checkedGroup = group
      const payee = values().toUserId
      const stays =
        payee === '' ||
        list.some(({ id }) => id === payee) ||
        (!group && payee === props.defaults.toUserId)
      if (!stays) set('toUserId', '')
    })
  )

  const payeeName = (id: string) =>
    people()?.find((user) => user.id === id)?.display_name ??
    (id === preset()?.id ? preset()?.label : undefined) ??
    'this person'

  const groupOptions = (): Option[] => [
    { id: '', label: 'No group' },
    ...(groups.data ?? []).map((group) => ({
      id: group.id,
      label: group.name,
    })),
  ]
  const payeeOptions = (): Option[] => [
    ...(people() ?? []).map((user) => ({
      id: user.id,
      label: `${isolate(user.display_name)} (@${user.handle})`,
    })),
    ...(preset() ? [preset() as Option] : []),
  ]
  const payeePlaceholder = () => {
    if (scope().isPending)
      return groupId() ? 'Loading members…' : 'Loading friends…'
    return groupId() ? 'Choose a member' : 'Choose a friend'
  }
  const payeeDescription = () => {
    if (scope().isError) {
      return (
        <span class='flex flex-wrap items-center gap-2'>
          {groupId()
            ? "Couldn't load the group's members."
            : "Couldn't load your friends."}
          <button
            type='button'
            class='text-v2-text-text-base underline'
            onClick={() => void scope().refetch()}
          >
            Try again
          </button>
        </span>
      )
    }
    if (people()?.length === 0 && !preset()) {
      return groupId()
        ? 'No one else is in this group.'
        : 'Add a friend before recording a payment.'
    }
    return undefined
  }

  const pending = () => createSettlement.isPending

  const focusFirstInvalid = (form: HTMLFormElement) =>
    queueMicrotask(() =>
      form
        .querySelector<HTMLElement>(
          '[data-component="select-v2"][data-invalid], [aria-invalid="true"]'
        )
        ?.focus()
    )

  const submit = async (form: HTMLFormElement) => {
    if (pending()) return
    setSubmitted(true)
    setRootError(undefined)
    const found = validate(values())
    setErrors(found)
    if (Object.keys(found).length > 0) return focusFirstInvalid(form)

    const current = values()
    const note = current.note.trim()
    const body: SettlementCreate = {
      to_user_id: current.toUserId,
      amount: { amount: current.amount.trim(), currency: 'USD' },
      ...(current.groupId ? { group_id: current.groupId } : {}),
      ...(note ? { note } : {}),
    }
    try {
      const settlement = await createSettlement.mutateAsync({
        body,
        idempotencyKey: idempotencyKey(body),
      })
      dialog.close()
      notify({
        variant: 'success',
        title: `Payment to ${isolate(settlement.to.display_name)} recorded. It counts once they confirm it.`,
      })
    } catch (error) {
      const placed: Errors = {}
      if (error instanceof ApiError) {
        for (const [key, message] of Object.entries(error.fields)) {
          const field = formFieldFor.get(key)
          if (field) placed[field] = message
        }
      }
      if (Object.keys(placed).length > 0) {
        setErrors(placed)
        focusFirstInvalid(form)
      } else {
        setRootError(
          isStatus(error, 404)
            ? `You can't pay ${isolate(payeeName(current.toUserId))} in this scope. Choose another group${current.groupId ? ', or No group' : ''}.`
            : errorMessage(error)
        )
      }
    }
  }

  return (
    <GuardedDialog
      title='Settle up'
      description='Record a payment you made outside Token Splitwise. It moves balances only after the recipient confirms it.'
      pending={pending()}
    >
      <form
        noValidate
        onSubmit={(event) => {
          event.preventDefault()
          void submit(event.currentTarget)
        }}
        class='contents'
      >
        <DialogBody class='gap-4 px-4'>
          <SelectField
            label='Group (optional)'
            options={groupOptions()}
            value={values().groupId}
            onValue={(value) => set('groupId', value)}
            error={errors().groupId}
            description={
              groups.isError ? (
                <span class='text-v2-state-fg-danger'>
                  Couldn't load your groups.
                </span>
              ) : undefined
            }
          />
          <SelectField
            label='Paid to'
            options={payeeOptions()}
            value={values().toUserId}
            onValue={(value) => set('toUserId', value)}
            placeholder={payeePlaceholder()}
            disabled={scope().isPending}
            error={errors().toUserId}
            description={payeeDescription()}
          />
          <TextField
            label='Amount (USD)'
            inputMode='decimal'
            autocomplete='off'
            placeholder='12.50'
            value={values().amount}
            onValue={(value) => set('amount', value)}
            error={errors().amount}
          />
          <TextField
            label='Note (optional)'
            autocomplete='off'
            maxLength={200}
            value={values().note}
            onValue={(value) => set('note', value)}
            error={errors().note}
          />
          <Show when={rootError()}>
            <p role='alert' class='text-[13px] text-v2-state-fg-danger'>
              {rootError()}
            </p>
          </Show>
        </DialogBody>
        <DialogFooter>
          <Button
            variant='neutral'
            disabled={pending()}
            onClick={() => dialog.close()}
          >
            Cancel
          </Button>
          <Button
            type='submit'
            variant={pending() ? 'loading' : 'contrast'}
            aria-disabled={pending()}
          >
            Record payment
          </Button>
        </DialogFooter>
      </form>
    </GuardedDialog>
  )
}
