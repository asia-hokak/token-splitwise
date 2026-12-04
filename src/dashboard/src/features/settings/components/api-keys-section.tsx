import { Suspense, lazy, useState } from 'react'
import { KeyRound, Plus } from 'lucide-react'
import { toast } from 'sonner'
import { Button } from '@/components/ui/button'
import { Card, CardContent, CardHeader, CardTitle } from '@/components/ui/card'
import {
  Table,
  TableBody,
  TableCaption,
  TableCell,
  TableHead,
  TableHeader,
  TableRow,
} from '@/components/ui/table'
import { ConfirmDialog } from '@/components/confirm-dialog'
import { DateOnly } from '@/components/date-time'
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
            <Table>
              <TableCaption className='sr-only'>API keys</TableCaption>
              <TableHeader>
                <TableRow>
                  <TableHead>Name</TableHead>
                  <TableHead>Key</TableHead>
                  <TableHead>Created</TableHead>
                  <TableHead>Last used</TableHead>
                  <TableHead className='text-end'>
                    <span className='sr-only'>Actions</span>
                  </TableHead>
                </TableRow>
              </TableHeader>
              <TableBody>
                {items.map((key) => (
                  <TableRow key={key.id}>
                    <TableCell className='font-medium'>
                      <span className='block w-max max-w-56 wrap-anywhere whitespace-normal'>
                        {key.name}
                      </span>
                    </TableCell>
                    <TableCell className='font-mono'>{key.prefix}…</TableCell>
                    <TableCell>
                      <DateOnly value={key.created_at} />
                    </TableCell>
                    <TableCell>
                      {key.last_used_at ? (
                        <DateOnly value={key.last_used_at} />
                      ) : (
                        'Never'
                      )}
                    </TableCell>
                    <TableCell className='text-end'>
                      <Button
                        variant='outline'
                        size='sm'
                        aria-label={`Revoke ${key.name}`}
                        onClick={() => setRevoking(key)}
                      >
                        Revoke
                      </Button>
                    </TableCell>
                  </TableRow>
                ))}
              </TableBody>
            </Table>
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
