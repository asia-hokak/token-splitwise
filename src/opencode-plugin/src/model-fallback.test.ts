import { type components, createClient } from '@token-splitwise/sdk'
import { expect, test } from 'bun:test'
import { PAGE_LIMIT } from './format'
import { warnOnModelFallback } from './model-fallback'
import { fakeContext, onePerPage, stubFetch, waitFor } from './test-support'
import type { CatalogModel, ConfigEntry, ModelRef, TuiEvents } from './tui'

const SCHEDULED = '01a23e4c-9aab-7690-8d5a-e7b9940b1991/ts-mock-priced'
const OTHER = '01a23e4c-9aa5-787a-98fb-b888f3b31481/ts-mock-priced'
const OTHER_NAME = "ts-mock-priced · Carol's Team OpenAI"
const MESSAGE = `Your configured model ${SCHEDULED} isn't available yet; OpenCode is using ${OTHER_NAME}. Pick ${SCHEDULED} in /models once it's ready.`
const NAMED = `Your configured model ts-mock-priced from Bob isn't available yet; OpenCode is using ${OTHER_NAME}. Pick ts-mock-priced from Bob in /models once it's ready.`

function borrowable(shareId: string): components['schemas']['Borrowable'] {
  const bob = { id: 'u_bob', handle: 'bob', display_name: 'Bob' }
  const provider = {
    id: 'prov_1',
    kind: 'openai_compatible' as const,
    display_name: 'Bob Mock',
  }
  return {
    provider: { ...provider, models: [{ id: 'ts-mock-priced' }] },
    owner: bob,
    via: { type: 'user', id: 'u_bob' },
    usable: false,
    share: {
      id: shareId,
      provider,
      lender: bob,
      grantee: { type: 'user', id: 'u_alice' },
      status: 'scheduled',
      approval_mode: 'auto',
      terms: { ends_at: '2026-12-31T00:00:00Z', models: ['ts-mock-priced'] },
      spent: { amount: '0', currency: 'USD' },
      requests_used: 0,
      created_at: '2026-12-01T00:00:00Z',
    },
  }
}

const listing = (...items: components['schemas']['Borrowable'][]) =>
  Response.json({ items })

const splitwise = (id: string): ModelRef => ({
  providerID: 'token-splitwise',
  id,
})

function watch({
  config = [configFile({ providerID: 'token-splitwise', model: SCHEDULED })],
  catalog = [{ ...splitwise(OTHER), name: OTHER_NAME }],
  agents = [],
  borrow,
}: {
  config?: ConfigEntry[] | (() => Promise<ConfigEntry[]>)
  catalog?: CatalogModel[] | null
  agents?: { id: string; model?: ModelRef }[]
  borrow?: (request: Request) => Response | Promise<Response>
} = {}) {
  const { ctx, toasts } = fakeContext()
  const { fetchImpl, requests } = stubFetch(borrow ?? (() => Response.error()))
  const client =
    borrow &&
    createClient({ baseUrl: 'https://splitwise.test/api', fetch: fetchImpl })
  const handlers: {
    [Type in keyof TuiEvents]: ((event: TuiEvents[Type]) => void)[]
  } = { 'session.step.started': [], 'config.updated': [] }
  warnOnModelFallback(
    {
      ...ctx,
      client: {
        ...ctx.client,
        config: {
          get: typeof config === 'function' ? config : async () => config,
        },
      },
      data: {
        on: (type, handler) => {
          handlers[type].push(handler)
          return () => {}
        },
        location: {
          agent: { list: () => agents },
          model: { list: () => catalog ?? undefined },
        },
      },
    },
    client
  )
  const step = async (sessionID: string, model = splitwise(OTHER)) => {
    for (const handler of handlers['session.step.started'])
      handler({ data: { sessionID, agent: 'build', model } })
    await Bun.sleep(1)
  }
  const configUpdated = async () => {
    for (const handler of handlers['config.updated']) handler({})
    await Bun.sleep(1)
  }
  return { toasts, requests, step, configUpdated }
}

function configFile(
  model?: Extract<ConfigEntry, { type: 'document' }>['info']['model']
) {
  return { type: 'document' as const, info: model ? { model } : {} }
}

test('warns once per session when OpenCode runs another model than the configured one', async () => {
  const { toasts, step } = watch()

  await step('ses_1')
  await step('ses_1')

  expect(toasts).toEqual([
    {
      title: 'Token Splitwise',
      message: MESSAGE,
      variant: 'warning',
      sessionID: 'ses_1',
    },
  ])

  await step('ses_2')

  expect(toasts.map((toast) => toast.sessionID)).toEqual(['ses_1', 'ses_2'])
})

test('warns about a configured model of the borrowed provider too', async () => {
  const { toasts, step } = watch({
    config: [
      configFile({ providerID: 'token-splitwise-borrowed', model: SCHEDULED }),
    ],
  })

  await step('ses_1')

  expect(toasts.map((toast) => toast.sessionID)).toEqual(['ses_1'])
})

test('takes the configured model from the last config document that sets one', async () => {
  const { toasts, step } = watch({
    config: [
      configFile({ providerID: 'token-splitwise', model: 'early/model' }),
      { type: 'directory' },
      configFile({ providerID: 'token-splitwise', model: SCHEDULED }),
      configFile(),
    ],
  })

  await step('ses_1')

  expect(toasts.map((toast) => toast.message)).toEqual([MESSAGE])
})

test('reads a configured model written as provider/model', async () => {
  const { toasts, step } = watch({
    config: [
      { type: 'document', info: { model: `token-splitwise/${SCHEDULED}` } },
    ],
  })

  await step('ses_1')

  expect(toasts.map((toast) => toast.message)).toEqual([MESSAGE])
})

test('names the model in use by its id when the catalog does not list it', async () => {
  const { toasts, step } = watch({ catalog: [] })

  await step('ses_1', { providerID: 'anthropic', id: 'claude-sonnet' })

  expect(toasts[0]?.message).toBe(
    `Your configured model ${SCHEDULED} isn't available yet; OpenCode is using claude-sonnet. Pick ${SCHEDULED} in /models once it's ready.`
  )
})

test('prefers the model configured for the step agent', async () => {
  const { toasts, step } = watch({
    agents: [{ id: 'build', model: splitwise(OTHER) }],
  })

  await step('ses_1')

  expect(toasts).toEqual([])
})

test('says nothing when the configured model is in the catalog', async () => {
  const { toasts, step } = watch({
    catalog: [
      { ...splitwise(OTHER), name: OTHER_NAME },
      { ...splitwise(SCHEDULED), name: 'Scheduled' },
    ],
  })

  await step('ses_1')

  expect(toasts).toEqual([])
})

test('says nothing when the configured model belongs to another provider', async () => {
  const { toasts, step } = watch({
    config: [configFile({ providerID: 'anthropic', model: 'claude-sonnet' })],
  })

  await step('ses_1')

  expect(toasts).toEqual([])
})

test('says nothing when no model is configured', async () => {
  const { toasts, step } = watch({ config: [configFile()] })

  await step('ses_1')

  expect(toasts).toEqual([])
})

test('says nothing when the step runs the configured model', async () => {
  const { toasts, step } = watch()

  await step('ses_1', splitwise(SCHEDULED))

  expect(toasts).toEqual([])
})

test('says nothing when the catalog has not loaded', async () => {
  const { toasts, step } = watch({ catalog: null })

  await step('ses_1')

  expect(toasts).toEqual([])
})

test('says nothing when the config cannot be read', async () => {
  const { toasts, step } = watch({
    config: async () => {
      throw new Error('rpc closed')
    },
  })

  await step('ses_1')

  expect(toasts).toEqual([])
})

test('reads the configured model again when the config changes', async () => {
  let configured = OTHER
  const { toasts, step, configUpdated } = watch({
    config: async () => [
      configFile({ providerID: 'token-splitwise', model: configured }),
    ],
  })

  await step('ses_1')
  configured = SCHEDULED
  await configUpdated()
  await step('ses_2')

  expect(toasts.map((toast) => toast.sessionID)).toEqual(['ses_2'])
})

test('names the configured model and its lender when the share is shared with you', async () => {
  const { toasts, requests, step } = watch({
    borrow: () =>
      listing(
        borrowable(OTHER.split('/')[0]!),
        borrowable(SCHEDULED.split('/')[0]!)
      ),
  })

  await step('ses_1')
  await waitFor(() => toasts.length > 0)

  expect(toasts.map((toast) => toast.message)).toEqual([NAMED])
  expect(requests.map((request) => request.url)).toEqual([
    `https://splitwise.test/api/borrow?limit=${PAGE_LIMIT}`,
  ])
})

test('finds the share on a later page of what is shared with you', async () => {
  const { toasts, step } = watch({
    borrow: (request) =>
      onePerPage(request, [
        borrowable(OTHER.split('/')[0]!),
        borrowable(SCHEDULED.split('/')[0]!),
      ]),
  })

  await step('ses_1')
  await waitFor(() => toasts.length > 0)

  expect(toasts.map((toast) => toast.message)).toEqual([NAMED])
})

test('names the configured model by its id when the lookup fails or misses the share', async () => {
  for (const borrow of [
    () => new Response(null, { status: 500 }),
    () => Response.error(),
    () => listing(borrowable(OTHER.split('/')[0]!)),
  ]) {
    const { toasts, step } = watch({ borrow })

    await step('ses_1')
    await waitFor(() => toasts.length > 0)

    expect(toasts.map((toast) => toast.message)).toEqual([MESSAGE])
  }
})

test('warns once when a second step starts while the lender is looked up', async () => {
  const { toasts, requests, step } = watch({
    borrow: async () => {
      await Bun.sleep(20)
      return listing(borrowable(SCHEDULED.split('/')[0]!))
    },
  })

  await step('ses_1')
  await step('ses_1')
  await waitFor(() => toasts.length > 0)
  await Bun.sleep(30)

  expect(toasts.map((toast) => toast.message)).toEqual([NAMED])
  expect(requests).toHaveLength(1)
})
