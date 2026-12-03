import { useState } from 'react'
import { zodResolver } from '@hookform/resolvers/zod'
import { unwrap } from '@token-splitwise/sdk'
import { Copy, LoaderCircle, TriangleAlert } from 'lucide-react'
import { useForm } from 'react-hook-form'
import { toast } from 'sonner'
import { api, isUnauthorized } from '@/lib/api'
import { z } from '@/lib/zod'
import { useMe } from '@/hooks/use-me'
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
import { Label } from '@/components/ui/label'
import { DateTime } from '@/components/date-time'
import { describeError } from '../utils'

const formSchema = z.object({
  password: z
    .string()
    .min(1, 'Enter your password.')
    .max(256, 'Password must be at most 256 characters.'),
})
type PasswordForm = z.infer<typeof formSchema>

type IssuedToken = { token: string; expiresAt: string }

// Not a mutation: the token stays out of the query client, and a wrong
// password's 401 never reaches the session-expiry listener.
export function ConnectOpenCodeDialog({ onClose }: { onClose: () => void }) {
  const returnFocus = useReturnFocus()
  const handle = useMe().data?.handle
  const [issued, setIssued] = useState<IssuedToken | null>(null)
  const form = useForm<PasswordForm>({
    resolver: zodResolver(formSchema),
    defaultValues: { password: '' },
  })
  const pending = form.formState.isSubmitting
  const rootError = form.formState.errors.root?.message

  const handleOpenChange = (open: boolean) => {
    if (!open && !pending) onClose()
  }

  const onSubmit = async ({ password }: PasswordForm) => {
    if (!handle) return
    form.resetField('password')
    try {
      const session = await unwrap(
        api.POST('/auth/login', {
          body: { handle, password, session_mode: 'bearer' },
        })
      )
      if (!session.token) {
        form.setError('root', {
          message: 'The server did not return a token. Try again.',
        })
        return
      }
      setIssued({ token: session.token, expiresAt: session.expires_at })
    } catch (error) {
      if (isUnauthorized(error)) {
        form.setError('password', { message: 'Password is incorrect.' })
      } else {
        form.setError('root', { message: describeError(error) })
      }
    }
  }

  const copyToken = async () => {
    if (!issued) return
    try {
      await navigator.clipboard.writeText(issued.token)
      toast.success('Session token copied.')
    } catch {
      toast.error("Couldn't copy. Select the token and copy it manually.")
    }
  }

  return (
    <Dialog open onOpenChange={handleOpenChange}>
      <DialogContent
        {...returnFocus}
        onInteractOutside={(event) => {
          if (issued) event.preventDefault()
        }}
        onEscapeKeyDown={(event) => {
          if (issued) event.preventDefault()
        }}
      >
        {issued ? (
          <>
            <DialogHeader className='text-start'>
              <DialogTitle>Copy your session token</DialogTitle>
              <DialogDescription>
                Set it as <code>TOKEN_SPLITWISE_SESSION_TOKEN</code> in the
                environment OpenCode runs in.
              </DialogDescription>
            </DialogHeader>
            <p
              role='alert'
              className='flex items-start gap-2 rounded-md border border-warning p-3 text-sm'
            >
              <TriangleAlert
                aria-hidden
                className='mt-0.5 size-4 shrink-0 text-warning'
              />
              You won&apos;t see this token again. Copy it now and keep it
              secret: it signs in as you.
            </p>
            <div className='grid gap-2'>
              <Label htmlFor='opencode-session-token'>Session token</Label>
              <div className='flex gap-2'>
                <Input
                  id='opencode-session-token'
                  readOnly
                  value={issued.token}
                  autoComplete='off'
                  spellCheck={false}
                  className='font-mono'
                  onFocus={(event) => event.currentTarget.select()}
                />
                <Button
                  autoFocus
                  variant='outline'
                  size='icon'
                  aria-label='Copy session token'
                  onClick={() => void copyToken()}
                >
                  <Copy aria-hidden />
                </Button>
              </div>
            </div>
            <p className='text-sm text-muted-foreground'>
              It lasts 14 days and expires <DateTime value={issued.expiresAt} />
              . Log out other sessions or change your password to end it sooner.
            </p>
            <DialogFooter>
              <Button onClick={onClose}>Done</Button>
            </DialogFooter>
          </>
        ) : (
          <>
            <DialogHeader className='text-start'>
              <DialogTitle>Connect OpenCode</DialogTitle>
              <DialogDescription>
                Confirm your password to get a session token for the OpenCode
                plugin. You stay signed in here.
              </DialogDescription>
            </DialogHeader>
            <Form {...form}>
              <form
                id='connect-opencode-form'
                noValidate
                onSubmit={form.handleSubmit(onSubmit)}
                className='space-y-4'
              >
                <FormField
                  control={form.control}
                  name='password'
                  render={({ field }) => (
                    <FormItem>
                      <FormLabel>Password</FormLabel>
                      <FormControl>
                        <Input
                          type='password'
                          autoComplete='current-password'
                          spellCheck={false}
                          {...field}
                        />
                      </FormControl>
                      <FormMessage />
                    </FormItem>
                  )}
                />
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
                form='connect-opencode-form'
                disabled={pending || !handle}
                aria-busy={pending}
              >
                {pending && (
                  <LoaderCircle aria-hidden className='animate-spin' />
                )}
                Get token
              </Button>
            </DialogFooter>
          </>
        )}
      </DialogContent>
    </Dialog>
  )
}
