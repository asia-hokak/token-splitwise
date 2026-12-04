import type { components } from '@token-splitwise/sdk'
import { KeyRound, TriangleAlert } from 'lucide-react'
import { Badge } from '@/components/ui/badge'
import { Button } from '@/components/ui/button'
import { DateOnly } from '@/components/date-time'
import { dotted } from '@/components/dotted'
import { ListRow, RowList } from '@/components/list-row'
import { isPayPerUse, providerKindLabels } from '@/components/provider-kind'
import { visibilityLabels } from '../data/data'
import { useLend } from './lend-provider'

type Provider = components['schemas']['Provider']

function MissingCredential({ provider }: { provider: Provider }) {
  const { setDialog } = useLend()
  return (
    <Button
      size='sm'
      variant='outline'
      aria-label={`Credential missing or unreadable — re-enter it for ${provider.display_name}`}
      className='h-auto border-warning py-1 text-start whitespace-normal text-warning hover:bg-background hover:text-warning hover:underline'
      onClick={() =>
        setDialog({ type: 'provider-edit', provider, focus: 'credential' })
      }
    >
      <TriangleAlert aria-hidden />
      Credential missing or unreadable — re-enter it
    </Button>
  )
}

function ProviderRow({ provider }: { provider: Provider }) {
  const { setDialog } = useLend()
  const models = provider.models
    .map((model) => model.display_name ?? model.id)
    .join(', ')

  return (
    <ListRow
      title={provider.display_name}
      meta={dotted([
        providerKindLabels[provider.kind],
        models,
        `Visible to ${visibilityLabels[provider.visibility]}`,
        <>
          Added <DateOnly value={provider.created_at} />
        </>,
      ])}
      status={
        <>
          {provider.subscription && (
            <Badge variant='secondary'>Subscription</Badge>
          )}
          {provider.credential_set && (
            <span className='inline-flex items-center gap-1.5 text-xs'>
              <KeyRound aria-hidden className='size-3.5 text-success' />
              API key stored
            </span>
          )}
        </>
      }
      action={
        // A subscription sign-in is re-sent by the owner's OpenCode, not entered here.
        provider.credential_set || !isPayPerUse(provider.kind) ? undefined : (
          <MissingCredential provider={provider} />
        )
      }
      menu={[
        {
          label: 'Edit',
          onSelect: () => setDialog({ type: 'provider-edit', provider }),
        },
        {
          label: 'Delete',
          destructive: true,
          onSelect: () => setDialog({ type: 'provider-delete', provider }),
        },
      ]}
    />
  )
}

export function ProvidersList({ data }: { data: Provider[] }) {
  return (
    <RowList label='Your providers'>
      {data.map((provider) => (
        <ProviderRow key={provider.id} provider={provider} />
      ))}
    </RowList>
  )
}
