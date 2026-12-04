import { Suspense, lazy, useState } from 'react'
import { KeyRound, Plus } from 'lucide-react'
import { toast } from 'sonner'
import { Button } from '@/components/ui/button'
import { Card, CardContent, CardHeader, CardTitle } from '@/components/ui/card'
import { ConfirmDialog } from '@/components/confirm-dialog'
import { DateOnly } from '@/components/date-time'
import { ListRow, RowList } from '@/components/list-row'
import { PagedSection } from '@/components/paged-section'
import { EmptyState } from '@/components/states/empty-state'
import { type ApiKey, useApiKeys, useRevokeApiKey } from '../queries'

const CreateApiKeyDialog = lazy(() =>
  import('./create-api-key-dialog').then((m) => ({
    default: m.CreateApiKeyDialog,
  }))
)

export function ApiKeysSection() {
  const keys = useApiKeys()
  const revokeKey = useRevokeApiKey()
  const [creating, setCreating] = useState(false)
  const [revoking, setRevoking] = useState<ApiKey | null>(null)

  return (
    <Card>
      <CardHeader className='flex flex-wrap items-center justify-between gap-2'>
        <div className='grid gap-1.5'>
          <CardTitle>
            <h2>API keys</h2>
          </CardTitle>
          <p className='text-sm text-muted-foreground'>
            Keys let the OpenCode plugin use the proxy as you.
          </p>
        </div>
        <Button onClick={() => setCreating(true)}>
          <Plus aria-hidden />
          Create key
        </Button>
      </CardHeader>
      <CardContent>
        <PagedSection
          query={keys}
          loadingLabel='Loading API keys…'
          errorTitle="Couldn't load API keys."
          empty={
            <EmptyState
              icon={KeyRound}
              title='No API keys yet'
              description='Create a key and paste it into the OpenCode plugin.'
            />
          }
        >
          {(items) => (
            <RowList label='API keys'>
              {items.map((key) => (
                <ListRow
                  key={key.id}
                  title={key.name}
                  meta={
                    <>
                      <span className='font-mono'>{key.prefix}…</span> · Created{' '}
                      <DateOnly value={key.created_at} /> ·{' '}
                      {key.last_used_at ? (
                        <>
                          Last used <DateOnly value={key.last_used_at} />
                        </>
                      ) : (
                        'Never used'
                      )}
                    </>
                  }
                  menu={[
                    {
                      label: 'Revoke',
                      destructive: true,
                      onSelect: () => setRevoking(key),
                    },
                  ]}
                />
              ))}
            </RowList>
          )}
        </PagedSection>
      </CardContent>

      {creating && (
        <Suspense fallback={null}>
          <CreateApiKeyDialog open onOpenChange={setCreating} />
        </Suspense>
      )}
      {revoking && (
        <ConfirmDialog
          open
          onOpenChange={(open) => !open && setRevoking(null)}
          title='Revoke API key?'
          description={`"${revoking.name}" (${revoking.prefix}…) stops working immediately. OpenCode sessions using it will fail.`}
          confirmLabel='Revoke'
          destructive
          onConfirm={async () => {
            const result = await revokeKey.mutateAsync(revoking.id)
            toast.success(
              result === 'gone'
                ? `API key "${revoking.name}" was already removed.`
                : `API key "${revoking.name}" revoked.`
            )
          }}
        />
      )}
    </Card>
  )
}
