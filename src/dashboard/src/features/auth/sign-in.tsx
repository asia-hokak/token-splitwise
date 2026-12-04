import { type ReactNode, useId } from 'react'
import { zodResolver } from '@hookform/resolvers/zod'
import { Link, getRouteApi } from '@tanstack/react-router'
import { unwrap } from '@token-splitwise/sdk'
import { Loader2 } from 'lucide-react'
import { useForm } from 'react-hook-form'
import { api, isStatus, isUnauthorized } from '@/lib/api'
import { z } from '@/lib/zod'
import { useForgetOpenCodeTheme } from '@/hooks/use-opencode-theme'
import { Button } from '@/components/ui/button'
import {
  Form,
  FormControl,
  FormField,
  FormItem,
  FormLabel,
  FormMessage,
  useFormField,
} from '@/components/ui/form'
import { Input } from '@/components/ui/input'
import { AuthLayout } from '@/components/layout/auth-layout'
import {
  authErrorMessage,
  handlePattern,
  handleRuleMessage,
  setServerFieldErrors,
  useFinishSignIn,
} from './auth-form'
import { InsecureOriginNotice } from './insecure-origin-notice'

const route = getRouteApi('/sign-in')

const formSchema = z.object({
  handle: z
    .string()
    .min(1, 'Handle is required.')
    .regex(handlePattern, handleRuleMessage),
  password: z
    .string()
    .min(1, 'Password is required.')
    .max(256, 'Password must be at most 256 characters.'),
})
type SignInForm = z.infer<typeof formSchema>

export function SignIn() {
  const { redirect } = route.useSearch()
  useForgetOpenCodeTheme()
  const finishSignIn = useFinishSignIn()
  const form = useForm<SignInForm>({
    resolver: zodResolver(formSchema),
    defaultValues: { handle: '', password: '' },
  })

  async function onSubmit(values: SignInForm) {
    try {
      const session = await unwrap(
        api.POST('/auth/login', {
          body: { ...values, session_mode: 'cookie' },
        })
      )
      await finishSignIn(session.user, redirect)
    } catch (error) {
      if (isUnauthorized(error)) {
        form.setError('root', {
          type: 'credentials',
          message: 'Handle or password is incorrect.',
        })
      } else if (!setServerFieldErrors(form, error, ['handle', 'password'])) {
        form.setError('root', {
          type: isStatus(error, 403) ? 'origin' : 'server',
          message: authErrorMessage(error),
        })
      }
    }
  }

  const rootError = form.formState.errors.root?.message
  const alertId = useId()
  const credentialsAlertId =
    form.formState.errors.root?.type === 'credentials' ? alertId : undefined

  return (
    <AuthLayout>
      <div className='flex flex-col gap-6'>
        <div className='flex flex-col gap-1'>
          <h1 className='text-2xl font-bold tracking-tight'>Sign in</h1>
          <p className='text-sm text-muted-foreground'>
            Enter your handle and password to continue.
          </p>
        </div>
        {/* https on this address would still get the 403, so it shows alone. */}
        {form.formState.errors.root?.type !== 'origin' && (
          <InsecureOriginNotice />
        )}
        <Form {...form}>
          <form
            noValidate
            onSubmit={form.handleSubmit(onSubmit)}
            className='flex flex-col gap-4'
          >
            <FormField
              control={form.control}
              name='handle'
              render={({ field }) => (
                <FormItem>
                  <FormLabel>Handle</FormLabel>
                  <CredentialControl alertId={credentialsAlertId}>
                    <Input
                      autoComplete='username'
                      autoCapitalize='none'
                      spellCheck={false}
                      {...field}
                    />
                  </CredentialControl>
                  <FormMessage />
                </FormItem>
              )}
            />
            <FormField
              control={form.control}
              name='password'
              render={({ field }) => (
                <FormItem>
                  <FormLabel>Password</FormLabel>
                  <CredentialControl alertId={credentialsAlertId}>
                    <Input
                      type='password'
                      autoComplete='current-password'
                      {...field}
                    />
                  </CredentialControl>
                  <FormMessage />
                </FormItem>
              )}
            />
            {rootError && (
              <p id={alertId} role='alert' className='text-sm text-destructive'>
                {rootError}
              </p>
            )}
            <Button type='submit' disabled={form.formState.isSubmitting}>
              {form.formState.isSubmitting && (
                <Loader2 className='animate-spin' aria-hidden />
              )}
              Sign in
            </Button>
          </form>
        </Form>
        <p className='text-center text-sm text-muted-foreground'>
          New to Token Splitwise?{' '}
          <Link
            to='/sign-up'
            search={{ redirect }}
            className='font-medium text-foreground underline underline-offset-4'
          >
            Create an account
          </Link>
        </p>
      </div>
    </AuthLayout>
  )
}

// Wrong credentials belong to both fields, so both point at the one alert.
function CredentialControl({
  alertId,
  children,
}: {
  alertId: string | undefined
  children: ReactNode
}) {
  const { error, formMessageId } = useFormField()
  const describedBy = [error && formMessageId, alertId].filter(Boolean)

  return (
    <FormControl
      aria-invalid={!!error || !!alertId}
      aria-describedby={describedBy.join(' ') || undefined}
    >
      {children}
    </FormControl>
  )
}
