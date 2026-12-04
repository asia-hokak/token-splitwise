import { createSignal } from 'solid-js'
import { render } from 'solid-js/web'
import type { components } from '@token-splitwise/sdk'
import { expect, test } from 'bun:test'
import { ShareTermsFields, toShareTerms } from '@/components/share-terms-form'
import { blocksOutputCap } from '@/lib/format'
import { valuesFromShare } from './ask-dialog'
import type { Borrowable } from './queries'

type Kind = components['schemas']['ProviderKind']

const models = [{ id: 'gpt-a' }, { id: 'gpt-b' }, { id: 'gpt-c' }]

const share = (kind: Kind): NonNullable<Borrowable['share']> => ({
  id: 's_1',
  provider: { id: 'p_1', kind, display_name: 'Work' },
  lender: { id: 'u_bob', handle: 'bob', display_name: 'Bob' },
  grantee: { type: 'user', id: 'u_alice' },
  status: 'active',
  approval_mode: 'auto',
  terms: {
    starts_at: '2026-01-01T00:00:00Z',
    ends_at: '2099-01-01T12:00:00Z',
    usd_limit: { amount: '5', currency: 'USD' },
    max_output_tokens: 2048,
    // gpt-z is no longer listed by the provider.
    models: ['gpt-c', 'gpt-z', 'gpt-a'],
  },
  spent: { amount: '0', currency: 'USD' },
  requests_used: 0,
  created_at: '2026-01-01T00:00:00Z',
})

// AskDialog's prefill on a usable share: valuesFromShare into the fields,
// whose mount effect clears the cap a provider refuses.
function askAgain(kind: Kind) {
  const [values, setValues] = createSignal(valuesFromShare(share(kind), models))
  const root = document.createElement('div')
  document.body.append(root)
  const dispose = render(
    () => (
      <ShareTermsFields
        values={values()}
        setValues={setValues}
        errors={{}}
        models={models}
        noOutputCap={blocksOutputCap(kind)}
      />
    ),
    root
  )
  const cap = root.querySelector<HTMLInputElement>(
    'input[name="maxOutputTokens"]'
  )
  const result = {
    field: cap?.value ?? null,
    ticked: [
      ...root.querySelectorAll<HTMLInputElement>('input[type="checkbox"]'),
    ].map((box) => box.checked),
    terms: toShareTerms(values()),
  }
  dispose()
  return result
}

test('asking again on a ChatGPT (Codex) share drops its output cap and keeps its models', () => {
  const { field, ticked, terms } = askAgain('chatgpt_codex')
  expect(field).toBeNull()
  expect(ticked).toEqual([true, false, true])
  expect(terms.max_output_tokens).toBeUndefined()
  expect(terms.models).toEqual(['gpt-a', 'gpt-c'])
  expect(terms.usd_limit).toEqual({ amount: '5', currency: 'USD' })
  expect(terms.starts_at).toBeUndefined()
})

test('asking again on another share keeps its output cap and models', () => {
  const { field, ticked, terms } = askAgain('openai')
  expect(field).toBe('2048')
  expect(ticked).toEqual([true, false, true])
  expect(terms.max_output_tokens).toBe(2048)
  expect(terms.models).toEqual(['gpt-a', 'gpt-c'])
})
