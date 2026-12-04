import { render } from 'solid-js/web'
import { QueryClient, QueryClientProvider } from '@tanstack/solid-query'
import type { components } from '@token-splitwise/sdk'
import { expect, test } from 'bun:test'
import { DialogProvider } from '@/vendor/opencode-ui/src/context/dialog'
import { RequestsSection } from './requests'

const RLO = '‮'

const provider: components['schemas']['Provider'] = {
  id: 'p_1',
  kind: 'anthropic',
  credential_type: 'api_key',
  display_name: `Claude${RLO}`,
  models: [],
  visibility: 'friends',
  subscription: false,
  credential_set: true,
  created_at: '2026-01-01T00:00:00Z',
}

const request: components['schemas']['ShareRequest'] = {
  id: 'r_1',
  provider_id: 'p_1',
  requester: { id: 'u_bob', handle: 'bob', display_name: `Bob${RLO}` },
  owner: { id: 'u_alice', handle: 'alice', display_name: 'Alice' },
  // A pending row's menu (Kobalte) does not render without Solid's compiler.
  status: 'declined',
  terms: {
    ends_at: '2099-01-31T00:00:00Z',
    usd_limit: { amount: '50', currency: 'USD' },
    models: [],
  },
  message: `please${RLO}`,
  group: { id: 'g_1', name: `Team${RLO}` },
  created_at: '2026-01-01T00:00:00Z',
}

const firstPage = <T,>(item: T) => ({
  pages: [{ items: [item] }],
  pageParams: [undefined],
})

test('a request row isolates each friend-controlled value from the fixed text after it', () => {
  // Tests render without Solid's compiler, so props are read once: the data
  // has to be there before the first render.
  const client = new QueryClient({
    defaultOptions: { queries: { staleTime: Infinity } },
  })
  client.setQueryData(['share-requests', 'incoming'], firstPage(request))
  client.setQueryData(['providers'], firstPage(provider))
  const root = document.createElement('div')
  document.body.append(root)
  const dispose = render(
    () => (
      <QueryClientProvider client={client}>
        <DialogProvider>
          <RequestsSection />
        </DialogProvider>
      </QueryClientProvider>
    ),
    root
  )
  const row = root.querySelector('li')
  const isolates = [...(row?.querySelectorAll('bdi') ?? [])]

  expect(row?.textContent).toContain('Limit $50.00')
  expect(isolates.map((bdi) => bdi.textContent)).toEqual(
    expect.arrayContaining([
      request.group?.name,
      provider.display_name,
      request.message,
    ])
  )
  for (const bdi of isolates) {
    expect(bdi.textContent).not.toContain('Limit')
    expect(bdi.textContent).not.toContain('2026')
    expect(bdi.textContent).not.toContain('2099')
  }
  dispose()
})
