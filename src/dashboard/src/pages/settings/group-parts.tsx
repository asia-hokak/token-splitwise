import { TextField } from '@/components/text-field'
import { createAuthForm } from '@/features/auth/auth-form'
import { describeError, serverFieldErrors, toastError } from '@/lib/errors'
import { z } from '@/lib/zod'
import { Button } from '@/vendor/opencode-ui/src/actions/button/button'
import { Badge } from '@/vendor/opencode-ui/src/data-display/badge/badge'
import { FormDialog, validateWith } from './parts'
import type { Group, GroupRole } from './queries'

const roles = {
  owner: { label: 'Owner', variant: 'accent' },
  admin: { label: 'Admin', variant: 'neutral' },
  member: { label: 'Member', variant: 'subtle' },
} as const

export function RoleBadge(props: { role: GroupRole }) {
  return (
    <Badge variant={roles[props.role].variant}>{roles[props.role].label}</Badge>
  )
}

const groupSchema = z.object({
  name: z
    .string()
    .trim()
    .min(1, 'Name is required.')
    .max(64, 'Name must be 64 characters or fewer.'),
  description: z
    .string()
    .trim()
    .max(500, 'Description must be 500 characters or fewer.'),
})

type GroupValues = { name: string; description: string }

// Mounted only while open, so the fields always start from the current group.
export function GroupFormDialog(props: {
  group?: Group
  onSubmit: (values: GroupValues) => Promise<void>
}) {
  const form = createAuthForm<keyof GroupValues>(
    {
      name: props.group?.name ?? '',
      description: props.group?.description ?? '',
    },
    validateWith(groupSchema)
  )
  const submit = form.onSubmit(async ({ name, description }) => {
    try {
      await props.onSubmit({
        name: name.trim(),
        description: description.trim(),
      })
    } catch (error) {
      const fields = serverFieldErrors(error, ['name', 'description'] as const)
      if (Object.keys(fields).length > 0) form.setFieldErrors(fields)
      else toastError(error, describeError(error))
    }
  })

  return (
    <FormDialog
      title={props.group ? 'Edit group' : 'Create group'}
      description={
        props.group
          ? 'Update the name and description members see.'
          : 'You become the owner and can add friends as members.'
      }
      locked={form.submitting()}
      onSubmit={(event) =>
        form.submitting() ? event.preventDefault() : void submit(event)
      }
      footer={
        <Button
          type='submit'
          variant={form.submitting() ? 'loading' : 'contrast'}
          aria-disabled={form.submitting()}
        >
          {props.group ? 'Save changes' : 'Create group'}
        </Button>
      }
    >
      <TextField
        label='Name'
        placeholder='Team GPU pool'
        autocomplete='off'
        value={form.values.name}
        onValue={(value) => form.set('name', value)}
        error={form.errors().name}
      />
      <TextField
        label='Description (optional)'
        autocomplete='off'
        value={form.values.description}
        onValue={(value) => form.set('description', value)}
        error={form.errors().description}
      />
    </FormDialog>
  )
}
