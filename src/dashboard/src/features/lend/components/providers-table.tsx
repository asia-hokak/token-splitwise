import { createColumnHelper, useTable } from '@tanstack/react-table'
import type { components } from '@token-splitwise/sdk'
import { KeyRound, Pencil, Trash2, TriangleAlert } from 'lucide-react'
import { Badge } from '@/components/ui/badge'
import { Button } from '@/components/ui/button'
import { DataTable } from '@/components/data-table/data-table'
import {
  type DataTableFeatures,
  dataTableFeatures,
} from '@/components/data-table/features'
import { DateOnly } from '@/components/date-time'
import { providerKindLabels } from '@/components/provider-kind'
import { visibilityLabels } from '../data/data'
import { useLend } from './lend-provider'

type Provider = components['schemas']['Provider']

const helper = createColumnHelper<DataTableFeatures, Provider>()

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

function ProviderActions({ provider }: { provider: Provider }) {
  const { setDialog } = useLend()
  return (
    <div className='flex justify-end gap-1'>
      <Button
        size='icon-sm'
        variant='ghost'
        aria-label={`Edit ${provider.display_name}`}
        onClick={() => setDialog({ type: 'provider-edit', provider })}
      >
        <Pencil aria-hidden />
      </Button>
      <Button
        size='icon-sm'
        variant='ghost'
        aria-label={`Delete ${provider.display_name}`}
        onClick={() => setDialog({ type: 'provider-delete', provider })}
      >
        <Trash2 aria-hidden className='text-destructive' />
      </Button>
    </div>
  )
}

const columns = helper.columns([
  helper.display({
    id: 'provider',
    header: 'Provider',
    cell: ({ row }) => (
      <div className='flex w-max max-w-56 flex-col wrap-anywhere whitespace-normal'>
        <span className='font-medium'>{row.original.display_name}</span>
        <span className='text-xs text-muted-foreground'>
          {providerKindLabels[row.original.kind]}
        </span>
        {row.original.subscription && (
          <Badge variant='secondary' className='mt-1'>
            Subscription
          </Badge>
        )}
      </div>
    ),
  }),
  helper.display({
    id: 'models',
    header: 'Models',
    cell: ({ row }) => (
      <span className='block w-max max-w-64 wrap-anywhere whitespace-normal'>
        {row.original.models
          .map((model) => model.display_name ?? model.id)
          .join(', ')}
      </span>
    ),
  }),
  helper.display({
    id: 'visibility',
    header: 'Visible to',
    cell: ({ row }) => visibilityLabels[row.original.visibility],
  }),
  helper.display({
    id: 'credential',
    header: 'API key',
    cell: ({ row }) =>
      row.original.credential_set ? (
        <span className='inline-flex items-center gap-1.5'>
          <KeyRound aria-hidden className='size-4 text-success' />
          Stored
        </span>
      ) : (
        <MissingCredential provider={row.original} />
      ),
  }),
  helper.display({
    id: 'created',
    header: 'Added',
    cell: ({ row }) => <DateOnly value={row.original.created_at} />,
  }),
  helper.display({
    id: 'actions',
    header: () => <span className='sr-only'>Actions</span>,
    cell: ({ row }) => <ProviderActions provider={row.original} />,
  }),
])

export function ProvidersTable({ data }: { data: Provider[] }) {
  const table = useTable({
    features: dataTableFeatures,
    columns,
    data,
    getRowId: (row) => row.id,
  })

  return <DataTable table={table} caption='Your providers' empty={null} />
}
