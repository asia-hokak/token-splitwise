import type { JSX } from 'solid-js'
import { render } from 'solid-js/web'
import { QueryClient, QueryClientProvider } from '@tanstack/solid-query'
import { expect, mock, test } from 'bun:test'
import { formatDate } from '@/lib/format'
import { DialogProvider } from '@/vendor/opencode-ui/src/context/dialog'
import { BorrowableList } from './borrowable-list'
import type { Borrowable } from './queries'

// Kobalte's menu does not render without Solid's compiler; the trigger keeps
// the labelling ListRow gives it.
mock.module('@/vendor/opencode-ui/src/navigation/menu/menu', () => {
  const Menu = (props: { children: JSX.Element }) => props.children
  Menu.Trigger = (props: { id: string; 'aria-labelledby': string }) => (
    <button id={props.id} aria-labelledby={props['aria-labelledby']} />
  )
  Menu.Portal = () => ''
  Menu.Content = () => ''
  Menu.Item = () => ''
  return { Menu }
})

const owner = { id: 'u_bob', handle: 'bob', display_name: 'Bob' }
const provider = {
  id: 'p_1',
  kind: 'anthropic',
  display_name: 'Claude',
} as const

const usable = (shareId: string, endsAt: string): Borrowable => ({
  provider: { ...provider, models: [{ id: 'claude-a' }] },
  owner,
  via: { type: 'user', id: owner.id },
  usable: true,
  share: {
    id: shareId,
    provider,
    lender: owner,
    grantee: { type: 'user', id: 'u_alice' },
    status: 'active',
    approval_mode: 'auto',
    terms: { ends_at: endsAt, models: ['claude-a'] },
    spent: { amount: '0', currency: 'USD' },
    requests_used: 0,
    created_at: '2026-01-01T00:00:00Z',
  },
})

const firstEnd = '2027-01-04T12:00:00Z'
const secondEnd = '2027-02-04T12:00:00Z'

const plain = (text: string | null | undefined) =>
  (text ?? '').replace(/[\u2068\u2069]/g, '')

// aria-labelledby names an element by its targets' text, hidden ones included.
function labelledName(element: Element) {
  return (element.getAttribute('aria-labelledby') ?? '')
    .split(' ')
    .map((id) => document.getElementById(id)?.textContent ?? '')
    .join(' ')
}

// Without Solid's compiler JSX children are created before the provider around
// them, outside its context; a function child is created inside it.
function withProviders(client: QueryClient, page: () => JSX.Element) {
  return (
    <QueryClientProvider client={client}>
      <DialogProvider>{page as unknown as JSX.Element}</DialogProvider>
    </QueryClientProvider>
  )
}

function names(items: Borrowable[]) {
  const root = document.createElement('div')
  document.body.append(root)
  const dispose = render(
    () =>
      withProviders(new QueryClient(), () => <BorrowableList items={items} />),
    root
  )
  const rows = [...root.querySelectorAll('li')].map((row) => ({
    action: plain(
      row.querySelector('button[aria-label]')?.getAttribute('aria-label')
    ),
    menu: plain(
      labelledName(row.querySelector('button[aria-labelledby]') ?? row)
    ),
  }))
  dispose()
  root.remove()
  return rows
}

test('twin shares of one provider name their Use button and menu by end date', () => {
  const [first, second] = names([
    usable('s_1', firstEnd),
    usable('s_2', secondEnd),
  ])

  expect(first).toEqual({
    action: `Use Claude until ${formatDate(firstEnd)}`,
    menu: `More actions for Claude until ${formatDate(firstEnd)}`,
  })
  expect(second).toEqual({
    action: `Use Claude until ${formatDate(secondEnd)}`,
    menu: `More actions for Claude until ${formatDate(secondEnd)}`,
  })
})

test('a lone usable share names its end date too', () => {
  expect(names([usable('s_1', firstEnd)])).toEqual([
    {
      action: `Use Claude until ${formatDate(firstEnd)}`,
      menu: `More actions for Claude until ${formatDate(firstEnd)}`,
    },
  ])
})

test('a provider with no share for you keeps its Ask name and has no menu', () => {
  const { share: _share, ...notShared } = usable('s_1', firstEnd)
  expect(names([{ ...notShared, usable: false }])).toEqual([
    { action: 'Ask Bob for Claude', menu: '' },
  ])
})
