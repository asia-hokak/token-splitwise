import { zodResolver } from '@hookform/resolvers/zod'
import { Link, getRouteApi } from '@tanstack/react-router'
import { unwrap } from '@token-splitwise/sdk'
import { Loader2 } from 'lucide-react'
import { useForm } from 'react-hook-form'
import { toast } from 'sonner'
import { api, isInsecureOrigin, isStatus } from '@/lib/api'
import { z } from '@/lib/zod'
import { useForgetOpenCodeTheme } from '@/hooks/use-opencode-theme'
import { Button } from '@/components/ui/button'
import {
  Form,
  FormControl,
  FormDescription,
  FormField,
  FormItem,
  FormLabel,
  FormMessage,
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

const route = getRouteApi('/sign-up')

const formSchema = z
  .object({
    display_name: z
      .string()
      .trim()
      .min(1, 'Display name is required.')
      .max(64, 'Display name must be at most 64 characters.'),
    handle: z
      .string()
      .min(1, 'Handle is required.')
      .regex(handlePattern, handleRuleMessage),
    password: z
      .string()
      .min(12, 'Password must be at least 12 characters.')
      .max(256, 'Password must be at most 256 characters.'),
    confirm_password: z.string().min(1, 'Confirm your password.'),
  })
  .refine((values) => values.password === values.confirm_password, {
    message: 'Passwords do not match.',
    path: ['confirm_password'],
  })
type SignUpForm = z.infer<typeof formSchema>

export function SignUp() {
  const { redirect } = route.useSearch()
  useForgetOpenCodeTheme()
  const finishSignIn = useFinishSignIn()
  const form = useForm<SignUpForm>({
    resolver: zodResolver(formSchema),
    defaultValues: {
      display_name: '',
      handle: '',
      password: '',
      confirm_password: '',
    },
  })

  async function onSubmit({ display_name, handle, password }: SignUpForm) {
    try {
      const session = await unwrap(
        api.POST('/auth/register', {
          body: { display_name, handle, password, session_mode: 'cookie' },
        })
      )
      toast.success(
        isInsecureOrigin()
          ? 'Your account is ready. Sign in over https to use it.'
          : 'Your account is ready.'
      )
      await finishSignIn(session.user, redirect)
    } catch (error) {
      if (isStatus(error, 409)) {
        form.setError('handle', {
          message: 'That handle is already taken. Choose another one.',
        })
      } else if (
        !setServerFieldErrors(form, error, [
          'display_name',
          'handle',
          'password',
        ])
      ) {
        form.setError('root', {
          type: isStatus(error, 403) ? 'origin' : 'server',
          message: authErrorMessage(error),
        })
      }
    }
  }

  const rootError = form.formState.errors.root?.message

  return (
    <AuthLayout>
      <div className='flex flex-col gap-6'>
        <div className='flex flex-col gap-1'>
          <h1 className='text-2xl font-bold tracking-tight'>
            Create an account
          </h1>
          <p className='text-sm text-muted-foreground'>
            Pick a handle your friends can find you by.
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
              name='display_name'
              render={({ field }) => (
                <FormItem>
                  <FormLabel>Display name</FormLabel>
                  <FormControl>
                    <Input autoComplete='nickname' {...field} />
                  </FormControl>
                  <FormMessage />
                </FormItem>
              )}
            />
            <FormField
              control={form.control}
              name='handle'
              render={({ field }) => (
                <FormItem>
                  <FormLabel>Handle</FormLabel>
                  <FormControl>
                    <Input
                      autoComplete='username'
                      autoCapitalize='none'
                      spellCheck={false}
                      {...field}
                    />
                  </FormControl>
                  <FormDescription>
                    3 to 32 lowercase letters, digits or underscores.
                  </FormDescription>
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
                  <FormControl>
                    <Input
                      type='password'
                      autoComplete='new-password'
                      {...field}
                    />
                  </FormControl>
                  <FormDescription>At least 12 characters.</FormDescription>
                  <FormMessage />
                </FormItem>
              )}
            />
            <FormField
              control={form.control}
              name='confirm_password'
              render={({ field }) => (
                <FormItem>
                  <FormLabel>Confirm password</FormLabel>
                  <FormControl>
                    <Input
                      type='password'
                      autoComplete='new-password'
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
            <Button type='submit' disabled={form.formState.isSubmitting}>
              {form.formState.isSubmitting && (
                <Loader2 className='animate-spin' aria-hidden />
              )}
              Create account
            </Button>
          </form>
        </Form>
        <p className='text-center text-sm text-muted-foreground'>
          Already have an account?{' '}
          <Link
            to='/sign-in'
            search={{ redirect }}
            className='font-medium text-foreground underline underline-offset-4'
          >
            Sign in
          </Link>
        </p>
      </div>
    </AuthLayout>
  )
}
