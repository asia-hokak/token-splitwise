import { type ErrorComponentProps, useRouter } from '@tanstack/react-router'
import { AuthLayout } from '@/components/layout/auth-layout'
import { errorMessage } from '@/components/paged-section'
import { ErrorState } from '@/components/states/error-state'
import { LoadingState } from '@/components/states/loading-state'

export function SessionPending() {
  return (
    <AuthLayout>
      <LoadingState label='Checking your session…' rows={3} />
    </AuthLayout>
  )
}

export function SessionError({ error }: ErrorComponentProps) {
  const router = useRouter()

  return (
    <AuthLayout>
      <ErrorState
        className='py-4'
        title='We could not check your session.'
        description={errorMessage(error)}
        onRetry={() => void router.invalidate()}
      />
    </AuthLayout>
  )
}
