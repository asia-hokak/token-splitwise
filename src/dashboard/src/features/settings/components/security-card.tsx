import { Suspense, lazy, useState } from 'react'
import { toast } from 'sonner'
import { Button } from '@/components/ui/button'
import { Card, CardContent, CardHeader, CardTitle } from '@/components/ui/card'
import { ConfirmDialog } from '@/components/confirm-dialog'
import { useLogoutOtherSessions } from '../queries'
import { describeError } from '../utils'

const ChangePasswordDialog = lazy(() =>
  import('./change-password-dialog').then((m) => ({
    default: m.ChangePasswordDialog,
  }))
)

export function SecurityCard() {
  const logoutOthers = useLogoutOtherSessions()
  const [changingPassword, setChangingPassword] = useState(false)
  const [confirmingLogout, setConfirmingLogout] = useState(false)

  return (
    <Card>
      <CardHeader>
        <CardTitle>
          <h2>Security</h2>
        </CardTitle>
      </CardHeader>
      <CardContent className='flex flex-col gap-4'>
        <div className='flex flex-wrap items-center justify-between gap-2'>
          <div>
            <p className='font-medium'>Password</p>
            <p className='text-sm text-muted-foreground'>
              Changing it signs out every other session.
            </p>
          </div>
          <Button variant='outline' onClick={() => setChangingPassword(true)}>
            Change password
          </Button>
        </div>
        <div className='flex flex-wrap items-center justify-between gap-2'>
          <div>
            <p className='font-medium'>Sessions</p>
            <p className='text-sm text-muted-foreground'>
              Sign out everywhere except here. API keys keep working.
            </p>
          </div>
          <Button variant='outline' onClick={() => setConfirmingLogout(true)}>
            Log out other sessions
          </Button>
        </div>
      </CardContent>

      {changingPassword && (
        <Suspense fallback={null}>
          <ChangePasswordDialog open onOpenChange={setChangingPassword} />
        </Suspense>
      )}
      <ConfirmDialog
        open={confirmingLogout}
        onOpenChange={setConfirmingLogout}
        title='Log out other sessions?'
        description='Every other browser and device signed in to your account is signed out. This one stays signed in, and API keys are not affected.'
        confirmLabel='Log out others'
        destructive
        onConfirm={async () => {
          try {
            await logoutOthers.mutateAsync()
          } catch (error) {
            throw new Error(describeError(error), { cause: error })
          }
          toast.success('Signed out of every other session.')
        }}
      />
    </Card>
  )
}
