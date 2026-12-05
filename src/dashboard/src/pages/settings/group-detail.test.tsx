import type { JSX } from 'solid-js'
import { render } from 'solid-js/web'
import { QueryClient, QueryClientProvider } from '@tanstack/solid-query'
import type { components } from '@token-splitwise/sdk'
import { expect, test } from 'bun:test'
import { formatDate } from '@/lib/format'
import { DialogProvider } from '@/vendor/opencode-ui/src/context/dialog'
import { GroupDetail } from './group-detail'

type Borrowable = components['schemas']['Borrowable']

const group: components['schemas']['Group'] = {
  id: 'g_1',
  name: 'Team',
  member_count: 2,
  my_role: 'member',
  created_at: '2026-01-01T00:00:00Z',
}
const owner = { id: 'u_bob', handle: 'bob', display_name: 'Bob' }
const provider = {
  id: 'p_1',
  kind: 'anthropic',
  display_name: 'Claude',
} as const

const item = (
  shareId: string,
  terms: components['schemas']['ShareTerms']
): Borrowable => ({
  provider: { ...provider, models: [{ id: 'claude-a' }] },
  owner,
  via: { type: 'group', id: group.id, display_name: group.name },
  usable: true,
  share: {
    id: shareId,
    provider,
    lender: owner,
    grantee: { type: 'group', id: group.id, display_name: group.name },
    status: 'active',
    approval_mode: 'auto',
    terms,
    spent: { amount: '0', currency: 'USD' },
    requests_used: 0,
    created_at: '2026-01-01T00:00:00Z',
  },
})

const firstEnd = '2027-01-04T12:00:00Z'
const secondEnd = '2027-02-04T12:00:00Z'

const page = <T,>(items: T[]) => ({
  pages: [{ items }],
  pageParams: [undefined],
})

// Without Solid's compiler JSX children are created before the provider around
// them, outside its context; a function child is created inside it.
function withProviders(client: QueryClient, page: () => JSX.Element) {
  return (
    <QueryClientProvider client={client}>
      <DialogProvider>{page as unknown as JSX.Element}</DialogProvider>
    </QueryClientProvider>
  )
}

function providerRows(items: Borrowable[]) {
  // Tests render without Solid's compiler, so props are read once: the data
  // has to be there before the first render.
  const client = new QueryClient({
    defaultOptions: { queries: { staleTime: Infinity } },
  })
  client.setQueryData(['groups', 'detail', group.id], group)
  client.setQueryData(['groups', 'members', group.id], page([]))
  client.setQueryData(['balances'], { entries: [] })
  client.setQueryData(['borrow', { groupId: group.id }], page(items))
  const root = document.createElement('div')
  document.body.append(root)
  const dispose = render(
    () =>
      // Hyperscript JSX reads a zero-argument function prop as a getter.
      withProviders(client, () => (
        <GroupDetail groupId={group.id} onBack={() => () => {}} />
      )),
    root
  )
  const heading = [...root.querySelectorAll('h3')].find(
    (h3) => h3.textContent === 'Providers shared in this group'
  )
  const card = heading?.closest('section')
  const rows = [...(card?.querySelectorAll('li') ?? [])].map(
    (row) => row.textContent
  )
  dispose()
  root.remove()
  return rows
}

test('twin shares in a group each show their end date and USD limit', () => {
  const rows = providerRows([
    item('s_1', {
      ends_at: firstEnd,
      usd_limit: { amount: '5', currency: 'USD' },
      models: ['claude-a'],
    }),
    item('s_2', { ends_at: secondEnd, models: ['claude-a'] }),
  ])

  expect(rows).toHaveLength(2)
  expect(rows[0]).toContain('Limit $5.00')
  expect(rows[0]).toContain(`Until ${formatDate(firstEnd)}`)
  expect(rows[1]).toContain('No USD cap')
  expect(rows[1]).toContain(`Until ${formatDate(secondEnd)}`)
})
