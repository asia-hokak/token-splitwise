import { useMe } from '@/hooks/use-me'
import { Card, CardContent, CardHeader, CardTitle } from '@/components/ui/card'
import { DateOnly } from '@/components/date-time'
import { ErrorState } from '@/components/states/error-state'
import { LoadingState } from '@/components/states/loading-state'
import { describeError } from '../utils'

export function ProfileCard() {
  const me = useMe()

  return (
    <Card>
      <CardHeader>
        <CardTitle>
          <h2>Profile</h2>
        </CardTitle>
      </CardHeader>
      <CardContent>
        {me.isPending ? (
          <LoadingState label='Loading profile…' rows={3} />
        ) : me.isError ? (
          <ErrorState
            title="Couldn't load your profile."
            description={describeError(me.error)}
            onRetry={() => void me.refetch()}
          />
        ) : (
          <dl className='grid gap-4 sm:grid-cols-3'>
            <div>
              <dt className='text-sm text-muted-foreground'>Display name</dt>
              <dd className='font-medium wrap-anywhere'>
                {me.data.display_name}
              </dd>
            </div>
            <div>
              <dt className='text-sm text-muted-foreground'>Handle</dt>
              <dd className='font-medium'>@{me.data.handle}</dd>
            </div>
            <div>
              <dt className='text-sm text-muted-foreground'>Member since</dt>
              <dd className='font-medium'>
                <DateOnly value={me.data.created_at} />
              </dd>
            </div>
          </dl>
        )}
      </CardContent>
    </Card>
  )
}
