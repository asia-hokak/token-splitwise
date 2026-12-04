import { render } from 'solid-js/web'
import { QueryClient, QueryClientProvider } from '@tanstack/solid-query'
import { expect, test } from 'bun:test'
import { DialogProvider } from '@/vendor/opencode-ui/src/context/dialog'
import { OutgoingRequestsList } from './outgoing-requests'
import type { ShareRequest } from './queries'

const RLO = '‮'

const request: ShareRequest = {
  id: 'r_1',
  provider_id: 'p_1',
  requester: { id: 'u_alice', handle: 'alice', display_name: 'Alice' },
  owner: { id: 'u_bob', handle: 'bob', display_name: `Bob${RLO}` },
  status: 'pending',
  terms: {
    ends_at: '2099-01-31T00:00:00Z',
    usd_limit: { amount: '50', currency: 'USD' },
    models: [],
  },
  group: { id: 'g_1', name: `Team${RLO}` },
  created_at: '2026-01-01T00:00:00Z',
}

test('an outgoing request row isolates each friend-controlled value from the fixed text after it', () => {
  const root = document.createElement('div')
  document.body.append(root)
  const dispose = render(
    () => (
      <QueryClientProvider client={new QueryClient()}>
        <DialogProvider>
          <OutgoingRequestsList
            items={[request]}
            providerNames={new Map([['p_1', `Claude${RLO}`]])}
          />
        </DialogProvider>
      </QueryClientProvider>
    ),
    root
  )
  const row = root.querySelector('li')
  const isolates = [...(row?.querySelectorAll('bdi') ?? [])]

  expect(row?.textContent).toContain('Limit $50.00')
  expect(isolates.map((bdi) => bdi.textContent)).toEqual(
    expect.arrayContaining([request.owner.display_name, request.group?.name])
  )
  for (const bdi of isolates) {
    expect(bdi.textContent).not.toContain('Limit')
    expect(bdi.textContent).not.toContain('2026')
    expect(bdi.textContent).not.toContain('2099')
  }
  dispose()
})
