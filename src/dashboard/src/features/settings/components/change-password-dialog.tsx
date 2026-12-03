import { zodResolver } from '@hookform/resolvers/zod'
import { ApiError } from '@token-splitwise/sdk'
import { LoaderCircle } from 'lucide-react'
import { useForm } from 'react-hook-form'
import { toast } from 'sonner'
import { z } from '@/lib/zod'
import { useReturnFocus } from '@/hooks/use-return-focus'
import { Button } from '@/components/ui/button'
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from '@/components/ui/dialog'
import {
  Form,
  FormControl,
  FormField,
  FormItem,
  FormLabel,
  FormMessage,
} from '@/components/ui/form'
import { Input } from '@/components/ui/input'
import { useChangePassword } from '../queries'
import { describeError } from '../utils'

const formSchema = z
  .object({
    current_password: z
      .string()
      .min(1, 'Enter your current password.')
      .max(256, 'Password must be at most 256 characters.'),
    new_password: z
      .string()
      .min(12, 'Password must be at least 12 characters.')
      .max(256, 'Password must be at most 256 characters.'),
    confirm_password: z.string().min(1, 'Confirm your new password.'),
  })
  .refine((values) => values.new_password === values.confirm_password, {
    message: 'Passwords do not match.',
    path: ['confirm_password'],
  })
type PasswordForm = z.infer<typeof formSchema>

const serverFields = ['current_password', 'new_password'] as const

const inputs = [
  {
    name: 'current_password',
    label: 'Current password',
    autoComplete: 'current-password',
  },
  { name: 'new_password', label: 'New password', autoComplete: 'new-password' },
  {
    name: 'confirm_password',
    label: 'Confirm new password',
    autoComplete: 'new-password',
  },
] as const

type ChangePasswordDialogProps = {
  open: boolean
  onOpenChange: (open: boolean) => void
}

export function ChangePasswordDialog({
  open,
  onOpenChange,
}: ChangePasswordDialogProps) {
  const returnFocus = useReturnFocus()
  const changePassword = useChangePassword()
  const form = useForm<PasswordForm>({
    resolver: zodResolver(formSchema),
    defaultValues: {
      current_password: '',
      new_password: '',
      confirm_password: '',
    },
  })
  const rootError = form.formState.errors.root?.message

  const handleOpenChange = (next: boolean) => {
    if (!next && changePassword.isPending) return
    onOpenChange(next)
  }

  const onSubmit = async ({ current_password, new_password }: PasswordForm) => {
    try {
      await changePassword.mutateAsync({ current_password, new_password })
    } catch (error) {
      const fields = error instanceof ApiError ? error.fields : {}
      const matched = serverFields.filter((name) => fields[name])
      for (const name of matched) {
        const message = fields[name]
        form.setError(name, {
          // Exact wording from src/server/internal/auth/password.go.
          message:
            name === 'current_password' && message === 'is incorrect'
              ? 'Your current password is incorrect.'
              : message,
        })
      }
      if (matched.length === 0) {
        form.setError('root', { message: describeError(error) })
      }
      return
    }
    toast.success('Password changed. Your other sessions were signed out.')
    onOpenChange(false)
  }

  return (
    <Dialog open={open} onOpenChange={handleOpenChange}>
      <DialogContent {...returnFocus}>
        <DialogHeader className='text-start'>
          <DialogTitle>Change password</DialogTitle>
          <DialogDescription>
            You stay signed in here. Every other session is signed out.
          </DialogDescription>
        </DialogHeader>
        <Form {...form}>
          <form
            id='change-password-form'
            onSubmit={form.handleSubmit(onSubmit)}
            className='space-y-4'
          >
            {inputs.map((input) => (
              <FormField
                key={input.name}
                control={form.control}
                name={input.name}
                render={({ field }) => (
                  <FormItem>
                    <FormLabel>{input.label}</FormLabel>
                    <FormControl>
                      <Input
                        type='password'
                        autoComplete={input.autoComplete}
                        spellCheck={false}
                        {...field}
                      />
                    </FormControl>
                    <FormMessage />
                  </FormItem>
                )}
              />
            ))}
            {rootError && (
              <p role='alert' className='text-sm text-destructive'>
                {rootError}
              </p>
            )}
          </form>
        </Form>
        <DialogFooter>
          <Button
            type='submit'
            form='change-password-form'
            disabled={changePassword.isPending}
          >
            {changePassword.isPending && (
              <LoaderCircle aria-hidden className='animate-spin' />
            )}
            Change password
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  )
}
