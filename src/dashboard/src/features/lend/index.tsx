import { Suspense, useId, useState } from 'react'
import type { components } from '@token-splitwise/sdk'
import { Inbox, Plus, Server, Share2 } from 'lucide-react'
import { Button } from '@/components/ui/button'
import { Label } from '@/components/ui/label'
import { NativeSelect } from '@/components/ui/native-select'
import { Header } from '@/components/layout/header'
import { Main } from '@/components/layout/main'
import { PagedSection } from '@/components/paged-section'
import { shareStatuses } from '@/components/share-status'
import { EmptyState } from '@/components/states/empty-state'
import { ThemeSwitch } from '@/components/theme-switch'
import {
  useIncomingRequests,
  useProviderIndex,
  useProviders,
  useShares,
} from './api'
import { IncomingRequestsTable } from './components/incoming-requests-table'
import { LendDialogs } from './components/lend-dialogs'
import { LendProvider, useLend } from './components/lend-provider'
import { ProvidersTable } from './components/providers-table'
import { SharesTable } from './components/shares-table'
import { shareStatusOptions } from './data/data'

type ShareStatus = components['schemas']['ShareStatus']

function ProvidersSection() {
  const { setDialog } = useLend()
  const providers = useProviders()

  return (
    <section
      aria-labelledby='providers-heading'
      className='flex flex-col gap-3'
    >
      <div className='flex flex-wrap items-end justify-between gap-2'>
        <h2 id='providers-heading' className='text-lg font-semibold'>
          Your providers
        </h2>
        <Button onClick={() => setDialog({ type: 'provider-create' })}>
          <Plus aria-hidden />
          Add provider
        </Button>
      </div>
      <PagedSection
        query={providers}
        loadingLabel='Loading your providers…'
        errorTitle="Couldn't load your providers."
        empty={
          <EmptyState
            icon={Server}
            title='No providers yet'
            description='Add an upstream provider with your API key to start sharing it.'
          />
        }
      >
        {(items) => <ProvidersTable data={items} />}
      </PagedSection>
    </section>
  )
}

function SharesSection() {
  const { setDialog } = useLend()
  const filterId = useId()
  const [status, setStatus] = useState<ShareStatus | null>(null)
  const shares = useShares(status)
  const providers = useProviderIndex()

  return (
    <section aria-labelledby='shares-heading' className='flex flex-col gap-3'>
      <div className='flex flex-wrap items-end justify-between gap-2'>
        <h2 id='shares-heading' className='text-lg font-semibold'>
          Your shares
        </h2>
        <div className='flex flex-wrap items-end gap-2'>
          <div className='flex flex-col gap-2'>
            <Label htmlFor={filterId}>Status</Label>
            <NativeSelect
              id={filterId}
              className='w-44'
              value={status ?? ''}
              onChange={(event) =>
                setStatus(
                  shareStatusOptions.find(
                    (option) => option === event.target.value
                  ) ?? null
                )
              }
            >
              <option value=''>All statuses</option>
              {shareStatusOptions.map((option) => (
                <option key={option} value={option}>
                  {shareStatuses[option].label}
                </option>
              ))}
            </NativeSelect>
          </div>
          <Button
            disabled={providers.size === 0}
            onClick={() => setDialog({ type: 'share-create' })}
          >
            <Share2 aria-hidden />
            Share a provider
          </Button>
        </div>
      </div>
      <PagedSection
        query={shares}
        loadingLabel='Loading your shares…'
        errorTitle="Couldn't load your shares."
        empty={
          <EmptyState
            icon={Share2}
            title={status ? 'No shares with this status' : 'No shares yet'}
            description='Share a provider with a friend or group to let them use it through the proxy.'
          />
        }
      >
        {(items) => <SharesTable data={items} />}
      </PagedSection>
    </section>
  )
}

function IncomingRequestsSection() {
  const requests = useIncomingRequests()
  const providers = useProviderIndex()

  return (
    <section aria-labelledby='requests-heading' className='flex flex-col gap-3'>
      <h2 id='requests-heading' className='text-lg font-semibold'>
        Requests for your providers
      </h2>
      <PagedSection
        query={requests}
        loadingLabel='Loading requests…'
        errorTitle="Couldn't load requests."
        empty={
          <EmptyState
            icon={Inbox}
            title='No requests'
            description='When someone asks for access to one of your providers, it appears here.'
          />
        }
      >
        {(items) => (
          <IncomingRequestsTable data={items} providers={providers} />
        )}
      </PagedSection>
    </section>
  )
}

export function Lend() {
  return (
    <LendProvider>
      <Header fixed>
        <ThemeSwitch className='ms-auto' />
      </Header>

      <Main className='flex flex-1 flex-col gap-4 sm:gap-6'>
        <div>
          <h1 className='text-2xl font-bold tracking-tight'>Lend</h1>
          <p className='text-muted-foreground'>
            Share your providers with friends and groups.
          </p>
        </div>
        <ProvidersSection />
        <SharesSection />
        <IncomingRequestsSection />
      </Main>

      <Suspense fallback={null}>
        <LendDialogs />
      </Suspense>
    </LendProvider>
  )
}
