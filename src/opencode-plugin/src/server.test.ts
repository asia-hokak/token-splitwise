import {
  type Mock,
  afterEach,
  beforeEach,
  describe,
  expect,
  spyOn,
  test,
} from 'bun:test'
import { chmodSync } from 'node:fs'
import { SETTINGS_RPC } from './constants'
import { type Feed, type GuiToast, createFeed } from './gui-feed'
import plugin, {
  MAX_MODELS,
  type ModelInfo,
  type PluginContext,
  type ProviderEditor,
  type ProviderInfo,
  type RpcCall,
  parseModelList,
  setupProvider,
} from './server'
import { saveSettings } from './settings-file'
import {
  KEY,
  SESSION,
  ENV as SESSION_ENV,
  removeDataHomes,
  stubFetch,
  tempDataHome,
  waitFor,
} from './test-support'

const ENV = { ...SESSION_ENV, TOKEN_SPLITWISE_API_KEY: KEY }
const OTHER_KEY = KEY.replace('test', 'other')

interface Added {
  info: ProviderInfo
  models: readonly ModelInfo[]
}

type Reload = () => Promise<unknown>
// As OpenCode's factory does, this only builds the error; the handler throws it.
const declared = (signal = new AbortController().signal): RpcCall => ({
  signal,
  error: (type, message, data) => ({ type, message, data }),
})

/** `reload` reruns the registered transform, as OpenCode does, so each reload appends to `added`. */
function fakeContext(options: Record<string, unknown> = {}) {
  const added: Added[] = []
  let latest: Added[] = []
  const editor: ProviderEditor = {
    add: (input) => {
      added.push(input)
      latest.push(input)
    },
  }
  const transforms: ((editor: ProviderEditor) => void)[] = []
  const fold = () => {
    latest = []
    transforms.forEach((callback) => callback(editor))
  }
  const rpc: {
    definition?: unknown
    reload?: Reload
    theme?: (input: unknown) => Promise<unknown>
    toasts?: (input: unknown) => Promise<{ seq: number; toasts: GuiToast[] }>
    dashboard?: (input: unknown) => Promise<unknown>
    flowStart?: (input: unknown, call?: RpcCall) => Promise<unknown>
    flowAnswer?: (input: unknown, call?: RpcCall) => Promise<unknown>
    flowCancel?: (input: unknown) => Promise<unknown>
    emitted: [string, GuiToast][]
  } = { emitted: [] }
  const hooks: {
    name: string
    callback: (event: { headers: Record<string, string> }) => void
    options: { providerID?: string }
  }[] = []
  // As OpenCode 2.4.1 runs model.request (core/src/plugin/hooks.ts): a scoped hook sees its provider only.
  const modelRequest = (providerID: string) => {
    const event = { headers: { 'x-other': 'kept' } as Record<string, string> }
    for (const hook of hooks)
      if (
        hook.name === 'model.request' &&
        (hook.options.providerID ?? providerID) === providerID
      )
        hook.callback(event)
    return event.headers
  }
  const ctx: PluginContext = {
    options,
    session: {
      hook: async (name, callback, hookOptions) => {
        hooks.push({ name, callback, options: hookOptions })
        return { dispose: async () => {} }
      },
    },
    provider: {
      transform: async (callback) => {
        transforms.push(callback)
        fold()
        return { dispose: async () => {} }
      },
      reload: async () => fold(),
    },
    rpc: {
      register: async (definition, handlers) => {
        rpc.definition = definition
        rpc.reload = () => handlers.reload()
        rpc.theme = (input) => handlers.theme(input)
        rpc.toasts = (input) => handlers.toasts(input)
        rpc.dashboard = (input) => handlers.dashboard(input)
        rpc.flowStart = (input, call) => handlers.flowStart(input, call)
        rpc.flowAnswer = (input, call) => handlers.flowAnswer(input, call)
        rpc.flowCancel = (input) => handlers.flowCancel(input)
        return {
          events: {
            emit: async (name, data) => void rpc.emitted.push([name, data]),
          },
        }
      },
    },
  }
  return { ctx, added, latest: () => latest, rpc, hooks, modelRequest }
}

const stops: (() => void)[] = []

async function setup(
  ctx: PluginContext,
  env: Record<string, string>,
  fetchImpl: typeof fetch,
  refreshMs?: number,
  feed?: Feed
) {
  const stop = await setupProvider(ctx, env, fetchImpl, refreshMs, feed)
  if (stop) stops.push(stop)
  return stop
}

const modelList = (ids: unknown[]) =>
  Response.json({
    object: 'list',
    data: ids.map((id) => ({ id, object: 'model', owned_by: 'bob' })),
  })

let warnSpy: Mock<typeof console.warn>
let logSpy: Mock<typeof console.log>
let errorSpy: Mock<typeof console.error>

beforeEach(() => {
  warnSpy = spyOn(console, 'warn').mockImplementation(() => {})
  logSpy = spyOn(console, 'log').mockImplementation(() => {})
  errorSpy = spyOn(console, 'error').mockImplementation(() => {})
})

afterEach(() => {
  stops.splice(0).forEach((stop) => stop())
  removeDataHomes()
  const printed = [warnSpy, logSpy, errorSpy]
    .flatMap((spy) => spy.mock.calls.flat())
    .join('\n')
  warnSpy.mockRestore()
  logSpy.mockRestore()
  errorSpy.mockRestore()
  expect(printed).not.toContain(KEY)
  expect(printed).not.toContain(SESSION)
  expect(printed).not.toContain('0123456789abcdef')
  expect(printed).not.toContain(OTHER_KEY)
})

describe('setupProvider', () => {
  test('adds token-splitwise at <server>/v1 with the listed models', async () => {
    const { ctx, added } = fakeContext()
    const { fetchImpl, requests } = stubFetch(() =>
      modelList(['01JD/claude-sonnet-4-5', 'prov_1/gpt-5'])
    )

    await setup(ctx, ENV, fetchImpl)

    expect(requests).toHaveLength(1)
    expect(requests[0]?.url).toBe('https://splitwise.test/v1/models')
    expect(requests[0]?.headers.get('Authorization')).toBe(`Bearer ${KEY}`)
    expect(requests[0]?.redirect).toBe('error')

    expect(added).toHaveLength(1)
    expect(added[0]?.info).toEqual({
      id: 'token-splitwise',
      name: 'Token Splitwise',
      activation: 'enabled',
      package: '@opencode/ai/providers/openai-compatible',
      settings: {
        baseURL: 'https://splitwise.test/v1',
        provider: 'token-splitwise',
      },
    })
    expect(
      added[0]?.models.map((model) => [
        model.id,
        model.modelID,
        model.providerID,
      ])
    ).toEqual([
      ['01JD/claude-sonnet-4-5', '01JD/claude-sonnet-4-5', 'token-splitwise'],
      ['prov_1/gpt-5', 'prov_1/gpt-5', 'token-splitwise'],
    ])
    expect(warnSpy).not.toHaveBeenCalled()
  })

  test('declares a responses model on the Responses package and every other model as before', async () => {
    const { ctx, added } = fakeContext()
    const { fetchImpl } = stubFetch(() =>
      Response.json({
        object: 'list',
        data: [
          { id: 's1/gpt-5-codex', api: 'responses' },
          { id: 's1/gpt-4o', api: 'chat_completions' },
          { id: 's1/plain' },
          { id: 's1/odd', api: 'Responses' },
        ],
      })
    )

    await setup(ctx, ENV, fetchImpl)

    const [responses, ...others] = added[0]?.models ?? []
    expect(responses?.package).toBe(
      '@opencode/ai/providers/openai-compatible-responses'
    )
    expect(responses?.settings).toEqual({ apiKey: false })
    expect(others).toHaveLength(3)
    for (const model of others) {
      expect(model).not.toHaveProperty('package')
      expect(model).not.toHaveProperty('settings')
    }
    expect(added[0]?.info.package).toBe(
      '@opencode/ai/providers/openai-compatible'
    )
  })

  test('never puts the API key in the provider or model settings OpenCode serves', async () => {
    const { ctx, added } = fakeContext()
    const { fetchImpl } = stubFetch(() =>
      modelList(['s1/model-a', 's2/model-b'])
    )

    await setup(ctx, ENV, fetchImpl)

    expect(added[0]?.models).toHaveLength(2)
    expect(JSON.stringify(added)).not.toContain(KEY)
  })

  test('sends the current API key from a model.request hook, and a changed key without a reload', async () => {
    const { ctx, added, modelRequest } = fakeContext()
    const { env } = tempDataHome()
    saveSettings(env, { url: 'https://saved.test', apiKey: KEY })
    const { fetchImpl, requests } = stubFetch(() => modelList(['s1/model-a']))

    await setup(ctx, env, fetchImpl, 1)
    expect(modelRequest('token-splitwise')).toEqual({
      'x-other': 'kept',
      authorization: `Bearer ${KEY}`,
    })

    saveSettings(env, { url: 'https://saved.test', apiKey: OTHER_KEY })
    await waitFor(
      () =>
        modelRequest('token-splitwise').authorization === `Bearer ${OTHER_KEY}`
    )
    const requestsBefore = requests.length
    await waitFor(() => requests.length >= requestsBefore + 3)

    expect(requests.at(-1)?.headers.get('Authorization')).toBe(
      `Bearer ${OTHER_KEY}`
    )
    expect(added).toHaveLength(1)
    expect(JSON.stringify(added)).not.toContain(OTHER_KEY)
  })

  test('scopes the model.request hook to the own and the borrowed provider', async () => {
    const { ctx, hooks, modelRequest } = fakeContext()
    const { fetchImpl } = stubFetch(() => modelList(['s1/model-a']))

    await setup(ctx, ENV, fetchImpl)

    expect(hooks.map(({ name, options }) => ({ name, options }))).toEqual([
      { name: 'model.request', options: { providerID: 'token-splitwise' } },
      {
        name: 'model.request',
        options: { providerID: 'token-splitwise-borrowed' },
      },
    ])
    expect(modelRequest('token-splitwise-borrowed').authorization).toBe(
      `Bearer ${KEY}`
    )
    expect(modelRequest('openai')).toEqual({ 'x-other': 'kept' })
  })

  test('registers no hook until a key is saved, and sends nothing once it is removed', async () => {
    const { ctx, latest, hooks, modelRequest } = fakeContext()
    const { env } = tempDataHome()
    saveSettings(env, { url: 'https://saved.test' })
    const { fetchImpl } = stubFetch(() => modelList(['s1/model-a']))

    await setup(ctx, env, fetchImpl, 1)
    expect(hooks).toEqual([])

    saveSettings(env, { url: 'https://saved.test', apiKey: KEY })
    await waitFor(() => latest().length === 1)
    expect(modelRequest('token-splitwise').authorization).toBe(`Bearer ${KEY}`)

    saveSettings(env, { url: 'https://saved.test' })
    await waitFor(() => latest().length === 0)
    expect(modelRequest('token-splitwise')).toEqual({ 'x-other': 'kept' })

    saveSettings(env, { url: 'https://saved.test', apiKey: KEY })
    await waitFor(() => latest().length === 1)
    expect(modelRequest('token-splitwise').authorization).toBe(`Bearer ${KEY}`)
    expect(hooks).toHaveLength(2)
  })

  test('names own and borrowed models after their owner and provider, under separate providers', async () => {
    const { ctx, added } = fakeContext()
    const { fetchImpl } = stubFetch(() =>
      Response.json({
        object: 'list',
        data: [
          {
            id: '01JD/claude-sonnet-4-5',
            object: 'model',
            owned_by: 'alice',
            provider_display_name: 'Anthropic',
            own: true,
          },
          {
            id: 'share_1/gpt-5',
            object: 'model',
            owned_by: 'bob',
            provider_display_name: 'Team OpenAI',
            own: false,
          },
        ],
      })
    )

    await setup(ctx, ENV, fetchImpl)

    expect(added[0]?.models.map((model) => [model.id, model.name])).toEqual([
      ['01JD/claude-sonnet-4-5', 'claude-sonnet-4-5 · Your Anthropic'],
    ])
    expect(added[1]?.models.map((model) => [model.id, model.name])).toEqual([
      ['share_1/gpt-5', "gpt-5 · bob's Team OpenAI"],
    ])
    // Its own provider puts the borrowed models under their own heading in /models.
    expect(added[1]?.info).toEqual({
      id: 'token-splitwise-borrowed',
      name: 'Borrowed (Token Splitwise)',
      activation: 'enabled',
      package: '@opencode/ai/providers/openai-compatible',
      settings: {
        baseURL: 'https://splitwise.test/v1',
        provider: 'token-splitwise-borrowed',
      },
    })
    expect(added[1]?.models[0]?.providerID).toBe('token-splitwise-borrowed')
    expect(added[0]?.models[0]?.providerID).toBe('token-splitwise')
  })

  describe('twin shares', () => {
    const A = '0194f3a2-7c1e-7000-8000-00000000a1b2'
    const B = '0194f3a2-7c1f-7000-8000-00000000c3d4'
    const C = '0194f3a2-7c20-7000-8000-00000000e5f6'
    const borrowed = (
      id: string,
      terms: { ends_at?: string; usd_limit?: string } = {},
      owner = 'bob'
    ) => ({
      id,
      object: 'model',
      owned_by: owner,
      provider_display_name: 'Bob Anthropic',
      own: false,
      ...(terms.ends_at !== undefined && { ends_at: terms.ends_at }),
      ...(terms.usd_limit !== undefined && {
        usd_limit: { amount: terms.usd_limit, currency: 'USD' },
      }),
    })
    const serve = (data: object[]) =>
      stubFetch(() => Response.json({ object: 'list', data }))
    const names = (added: Added[]) =>
      added
        .find(({ info }) => info.id === 'token-splitwise-borrowed')
        ?.models.map((model) => [model.id, model.name])
    const END = '2026-12-31T00:00:00Z'

    test("names twin shares of one lender's provider apart by end date, from the model list alone", async () => {
      const { ctx, added } = fakeContext()
      const { fetchImpl, requests } = serve([
        borrowed(`${A}/claude-sonnet-4-5`, { ends_at: END, usd_limit: '50' }),
        borrowed(`${A}/claude-haiku-4-5`, { ends_at: END, usd_limit: '50' }),
        borrowed(`${B}/claude-sonnet-4-5`, {
          ends_at: '2027-01-07T12:30:00Z',
          usd_limit: '50',
        }),
      ])

      await setup(ctx, ENV, fetchImpl)

      expect(names(added)).toEqual([
        [
          `${A}/claude-sonnet-4-5`,
          "claude-sonnet-4-5 · bob's Bob Anthropic · until 2026-12-31 00:00 UTC",
        ],
        [`${A}/claude-haiku-4-5`, "claude-haiku-4-5 · bob's Bob Anthropic"],
        [
          `${B}/claude-sonnet-4-5`,
          "claude-sonnet-4-5 · bob's Bob Anthropic · until 2027-01-07 12:30 UTC",
        ],
      ])
      expect(requests.map((request) => new URL(request.url).pathname)).toEqual([
        '/v1/models',
      ])
    })

    test('names twins with the same end apart by USD limit, and identical twins by share id', async () => {
      const { ctx, added } = fakeContext()
      const { fetchImpl } = serve([
        borrowed(`${A}/claude-sonnet-4-5`, { ends_at: END, usd_limit: '50' }),
        borrowed(`${B}/claude-sonnet-4-5`, { ends_at: END }),
        borrowed(`${A}/claude-haiku-4-5`, { ends_at: END, usd_limit: '50' }),
        borrowed(`${C}/claude-haiku-4-5`, { ends_at: END, usd_limit: '50' }),
      ])

      await setup(ctx, ENV, fetchImpl)

      expect(names(added)).toEqual([
        [
          `${A}/claude-sonnet-4-5`,
          "claude-sonnet-4-5 · bob's Bob Anthropic · $50.00 limit",
        ],
        [
          `${B}/claude-sonnet-4-5`,
          "claude-sonnet-4-5 · bob's Bob Anthropic · no USD cap",
        ],
        [
          `${A}/claude-haiku-4-5`,
          "claude-haiku-4-5 · bob's Bob Anthropic · share a1b2",
        ],
        [
          `${C}/claude-haiku-4-5`,
          "claude-haiku-4-5 · bob's Bob Anthropic · share e5f6",
        ],
      ])
    })

    test('names twins apart by share id when an older server sends no end', async () => {
      const { ctx, added } = fakeContext()
      const { fetchImpl } = serve([
        borrowed(`${A}/claude-sonnet-4-5`),
        borrowed(`${B}/claude-sonnet-4-5`, {
          ends_at: '2027-01-07T12:30:00Z',
        }),
      ])

      await setup(ctx, ENV, fetchImpl)

      expect(names(added)).toEqual([
        [
          `${A}/claude-sonnet-4-5`,
          "claude-sonnet-4-5 · bob's Bob Anthropic · share a1b2",
        ],
        [
          `${B}/claude-sonnet-4-5`,
          "claude-sonnet-4-5 · bob's Bob Anthropic · share c3d4",
        ],
      ])
    })

    test('a single share keeps its name, and one provider name from different lenders gets no label', async () => {
      const { ctx, added } = fakeContext()
      const { fetchImpl } = serve([
        borrowed(`${A}/claude-sonnet-4-5`, { ends_at: END }, 'bob'),
        borrowed(`${B}/claude-sonnet-4-5`, { ends_at: END }, 'carol'),
        borrowed(`${C}/claude-haiku-4-5`, { ends_at: END }, 'bob'),
      ])

      await setup(ctx, ENV, fetchImpl)

      expect(names(added)).toEqual([
        [`${A}/claude-sonnet-4-5`, "claude-sonnet-4-5 · bob's Bob Anthropic"],
        [`${B}/claude-sonnet-4-5`, "claude-sonnet-4-5 · carol's Bob Anthropic"],
        [`${C}/claude-haiku-4-5`, "claude-haiku-4-5 · bob's Bob Anthropic"],
      ])
    })

    test('names twins apart by share id when an end is not a timestamp', async () => {
      const { ctx, added } = fakeContext()
      const { fetchImpl } = serve([
        borrowed(`${A}/claude-sonnet-4-5`, {
          ends_at: 'soon\u001b[31m',
          usd_limit: '1e9\u202e',
        }),
        borrowed(`${B}/claude-sonnet-4-5`, { ends_at: END }),
      ])

      await setup(ctx, ENV, fetchImpl)

      expect(names(added)).toEqual([
        [
          `${A}/claude-sonnet-4-5`,
          "claude-sonnet-4-5 · bob's Bob Anthropic · share a1b2",
        ],
        [
          `${B}/claude-sonnet-4-5`,
          "claude-sonnet-4-5 · bob's Bob Anthropic · share c3d4",
        ],
      ])
    })
  })

  test('still adds the provider without models when the server is unreachable', async () => {
    const { ctx, added } = fakeContext()
    const { fetchImpl } = stubFetch(() => {
      throw new TypeError(`connect ECONNREFUSED; Authorization: Bearer ${KEY}`)
    })

    await setup(ctx, ENV, fetchImpl)

    expect(added).toHaveLength(1)
    expect(added[0]?.models).toEqual([])
    expect(warnSpy.mock.calls[0]?.[0]).toBe(
      '[token-splitwise] GET /v1/models failed: the server could not be reached; the provider was added without models'
    )
  })

  test('reports a timeout distinctly', async () => {
    const { ctx, added } = fakeContext()
    const { fetchImpl } = stubFetch(() => {
      throw new DOMException('The operation timed out.', 'TimeoutError')
    })

    await setup(ctx, ENV, fetchImpl)

    expect(added[0]?.models).toEqual([])
    expect(warnSpy.mock.calls[0]?.[0]).toContain(
      'GET /v1/models timed out after 5s'
    )
  })

  test('points at the key on 401 without echoing the error body', async () => {
    const { ctx, added } = fakeContext()
    const { fetchImpl } = stubFetch(() =>
      Response.json(
        { error: { code: 'unauthorized', message: `bad key ${KEY}` } },
        { status: 401 }
      )
    )

    await setup(ctx, ENV, fetchImpl)

    expect(added[0]?.models).toEqual([])
    expect(warnSpy.mock.calls[0]?.[0]).toContain(
      'returned HTTP 401 (check the API key in /splitwise → Settings)'
    )
  })

  test.each([
    [
      'a body that is not JSON',
      () => new Response('<html>', { status: 200 }),
      'not JSON',
    ],
    [
      'a body of the wrong shape',
      () => Response.json({ data: 'nope' }),
      'unexpected body',
    ],
  ])('treats %s as a failed fetch', async (_name, respond, expected) => {
    const { ctx, added } = fakeContext()
    const { fetchImpl } = stubFetch(respond)

    await setup(ctx, ENV, fetchImpl)

    expect(added[0]?.models).toEqual([])
    expect(warnSpy.mock.calls[0]?.[0]).toContain(expected)
  })

  test('adds nothing and warns when the proxy key is missing', async () => {
    const { ctx, added } = fakeContext()
    const { fetchImpl, requests } = stubFetch(() => modelList([]))

    await setup(
      ctx,
      { TOKEN_SPLITWISE_URL: 'https://splitwise.test' },
      fetchImpl
    )

    expect(requests).toHaveLength(0)
    expect(added).toHaveLength(0)
    expect(warnSpy.mock.calls[0]?.[0]).toContain('no API key is set')
  })

  test('adds nothing, fetches nothing and does not throw when misconfigured', async () => {
    const { ctx, added } = fakeContext({ apiKey: KEY })
    const { fetchImpl, requests } = stubFetch(() => modelList([]))

    await setup(ctx, ENV, fetchImpl)

    expect(requests).toHaveLength(0)
    expect(added).toHaveLength(0)
    expect(warnSpy.mock.calls[0]?.[0]).toContain(
      'not configured: unknown plugin option "apiKey"'
    )
  })

  test('reloads the provider with the new models when the list changes', async () => {
    const { ctx, added } = fakeContext()
    let ids = ['s1/model-a']
    const { fetchImpl, requests } = stubFetch(() => modelList(ids))

    await setup(ctx, ENV, fetchImpl, 1)
    ids = ['s1/model-a', 's2/model-b']
    await waitFor(() => added.length === 2)
    const requestsBefore = requests.length
    await waitFor(() => requests.length >= requestsBefore + 3)

    expect(added).toHaveLength(2)
    expect(added[1]?.models.map((model) => model.id)).toEqual([
      's1/model-a',
      's2/model-b',
    ])
    expect(requests.every((request) => request.redirect === 'error')).toBe(true)
    expect(warnSpy).not.toHaveBeenCalled()
  })

  test('reloads the provider when a provider is renamed, and not while nothing changes', async () => {
    const { ctx, added } = fakeContext()
    let provider = 'OpenAI'
    const { fetchImpl, requests } = stubFetch(() =>
      Response.json({
        object: 'list',
        data: [
          {
            id: 's1/gpt-5',
            object: 'model',
            owned_by: 'bob',
            provider_display_name: provider,
            own: false,
          },
        ],
      })
    )

    // Each fold adds the own provider and, with a share listed, the borrowed one.
    await setup(ctx, ENV, fetchImpl, 1)
    await waitFor(() => requests.length >= 4)
    expect(added).toHaveLength(2)

    provider = 'Team OpenAI'
    await waitFor(() => added.length === 4)
    const requestsBefore = requests.length
    await waitFor(() => requests.length >= requestsBefore + 3)

    expect(added).toHaveLength(4)
    expect(added[3]?.models.map((model) => [model.id, model.name])).toEqual([
      ['s1/gpt-5', "gpt-5 · bob's Team OpenAI"],
    ])
  })

  test('keeps the current models while the refresh fails, quietly', async () => {
    const { ctx, added } = fakeContext()
    let up = true
    const { fetchImpl, requests } = stubFetch(() => {
      if (up) return modelList(['s1/model-a'])
      throw new TypeError('connect ECONNREFUSED')
    })

    await setup(ctx, ENV, fetchImpl, 1)
    up = false
    await waitFor(() => requests.length >= 4)

    expect(added).toHaveLength(1)
    expect(added[0]?.models.map((model) => model.id)).toEqual(['s1/model-a'])
    expect(warnSpy).not.toHaveBeenCalled()
  })

  test('adds the models once the server answers after a failed start', async () => {
    const { ctx, added } = fakeContext()
    let up = false
    const { fetchImpl } = stubFetch(() => {
      if (up) return modelList(['s1/model-a'])
      throw new TypeError('connect ECONNREFUSED')
    })

    await setup(ctx, ENV, fetchImpl, 1)
    expect(added[0]?.models).toEqual([])
    up = true
    await waitFor(() => added.length === 2)

    expect(added[1]?.models.map((model) => model.id)).toEqual(['s1/model-a'])
  })

  test('retries a failed reload at the next refresh', async () => {
    const { ctx, added } = fakeContext()
    let failures = 1
    const flaky: PluginContext = {
      ...ctx,
      provider: {
        ...ctx.provider,
        reload: async () => {
          if (failures-- > 0) throw new Error('reload failed')
          await ctx.provider.reload()
        },
      },
    }
    let ids = ['s1/model-a']
    const { fetchImpl } = stubFetch(() => modelList(ids))

    await setup(flaky, ENV, fetchImpl, 1)
    ids = ['s1/model-a', 's2/model-b']
    await waitFor(() => added.length === 2)

    expect(added[1]?.models.map((model) => model.id)).toEqual([
      's1/model-a',
      's2/model-b',
    ])
    expect(warnSpy.mock.calls).toEqual([
      [
        '[token-splitwise] reloading the model list failed; retrying at the next refresh',
      ],
    ])
  })

  test('the reload RPC says when the provider could not be reloaded', async () => {
    const { ctx, rpc } = fakeContext()
    const failing: PluginContext = {
      ...ctx,
      provider: {
        ...ctx.provider,
        reload: () => Promise.reject(new Error('reload failed')),
      },
    }
    let ids = ['s1/model-a']
    const { fetchImpl } = stubFetch(() => modelList(ids))

    await setup(failing, ENV, fetchImpl, 60_000)
    ids = ['s1/model-a', 's2/model-b']

    expect(await rpc.reload?.()).toEqual({ status: 'reload_failed', models: 1 })
  })

  test('the reload RPC says when it kept the models of a registered provider', async () => {
    const { ctx, rpc, latest } = fakeContext()
    let up = true
    const { fetchImpl } = stubFetch(() => {
      if (up) return modelList(['s1/model-a', 's2/model-b'])
      throw new TypeError('connect ECONNREFUSED')
    })

    await setup(ctx, ENV, fetchImpl, 60_000)
    up = false

    expect(await rpc.reload?.()).toEqual({
      status: 'refresh_failed',
      models: 2,
      reason: 'GET /v1/models failed: the server could not be reached',
    })
    expect(latest()[0]?.models).toHaveLength(2)
  })

  test('stops refreshing when unloaded mid-refresh, without reloading', async () => {
    const { ctx, added } = fakeContext()
    const { promise: answered, resolve: answer } =
      Promise.withResolvers<Response>()
    const { fetchImpl, requests } = stubFetch(() =>
      requests.length === 1 ? modelList(['s1/model-a']) : answered
    )

    const stop = await setup(ctx, ENV, fetchImpl, 1)
    await waitFor(() => requests.length === 2)
    stop?.()
    answer(modelList(['s1/model-a', 's2/model-b']))
    await Bun.sleep(30)

    expect(requests).toHaveLength(2)
    expect(added).toHaveLength(1)
  })

  test('adds the provider from the saved URL and key when the environment has neither', async () => {
    const { ctx, added } = fakeContext()
    const { env } = tempDataHome()
    saveSettings(env, { url: 'https://saved.test', apiKey: KEY })
    const { fetchImpl, requests } = stubFetch(() => modelList(['s1/model-a']))

    await setup(ctx, env, fetchImpl)

    expect(requests[0]?.url).toBe('https://saved.test/v1/models')
    expect(requests[0]?.headers.get('Authorization')).toBe(`Bearer ${KEY}`)
    expect(added[0]?.info.settings.baseURL).toBe('https://saved.test/v1')
    expect(warnSpy).not.toHaveBeenCalled()
  })

  test('warns about a refused settings file and still starts from the environment', async () => {
    const { ctx, added } = fakeContext()
    const { env, path } = tempDataHome()
    saveSettings(env, { url: 'https://saved.test', apiKey: KEY })
    chmodSync(path, 0o644)
    const { fetchImpl } = stubFetch(() => modelList([]))

    await setup(ctx, { ...ENV, ...env }, fetchImpl)

    expect(added[0]?.info.settings.baseURL).toBe('https://splitwise.test/v1')
    expect(warnSpy.mock.calls[0]?.[0]).toBe(
      `[token-splitwise] Ignored the settings file ${path}: other users can read or change it; run "chmod 600 ${path}"`
    )
  })

  test('warns when saved credentials belong to another server', async () => {
    const { ctx, added } = fakeContext()
    const { env } = tempDataHome()
    saveSettings(env, { url: 'https://saved.test', apiKey: KEY })
    const { fetchImpl, requests } = stubFetch(() => modelList([]))

    await setup(
      ctx,
      { TOKEN_SPLITWISE_URL: 'https://splitwise.test', ...env },
      fetchImpl
    )

    expect(requests).toHaveLength(0)
    expect(added).toHaveLength(0)
    expect(warnSpy.mock.calls[0]?.[0]).toBe(
      '[token-splitwise] The saved credentials were not used: they were saved for https://saved.test, and the server in effect is https://splitwise.test (from TOKEN_SPLITWISE_URL)'
    )
  })

  test('picks up a changed settings file at the next refresh', async () => {
    const { ctx, latest } = fakeContext()
    const { env } = tempDataHome()
    saveSettings(env, { url: 'https://a.test', apiKey: KEY })
    const { fetchImpl, requests } = stubFetch(() => modelList(['s1/model-a']))

    await setup(ctx, env, fetchImpl, 1)
    expect(latest()[0]?.info.settings.baseURL).toBe('https://a.test/v1')
    saveSettings(env, { url: 'https://b.test', apiKey: KEY })
    await waitFor(
      () => latest()[0]?.info.settings.baseURL === 'https://b.test/v1'
    )

    expect(requests.at(-1)?.url).toBe('https://b.test/v1/models')
    expect(requests.at(-1)?.headers.get('Authorization')).toBe(`Bearer ${KEY}`)
    expect(latest()).toHaveLength(1)
    expect(warnSpy).not.toHaveBeenCalled()
  })

  test('adds the provider once a key is saved, and removes it when the key is removed', async () => {
    const { ctx, latest } = fakeContext()
    const { env } = tempDataHome()
    saveSettings(env, { url: 'https://saved.test' })
    const { fetchImpl } = stubFetch(() => modelList(['s1/model-a']))

    await setup(ctx, env, fetchImpl, 1)
    expect(latest()).toEqual([])
    saveSettings(env, { url: 'https://saved.test', apiKey: KEY })
    await waitFor(() => latest().length === 1)
    expect(latest()[0]?.models.map((model) => model.id)).toEqual(['s1/model-a'])

    saveSettings(env, { url: 'https://saved.test' })
    await waitFor(() => latest().length === 0)
    expect(
      warnSpy.mock.calls.filter(([line]) =>
        String(line).includes('no API key is set')
      )
    ).toHaveLength(2)
  })

  test('registers a reload RPC that takes no input', async () => {
    const { ctx, rpc } = fakeContext()
    const { fetchImpl } = stubFetch(() => modelList([]))

    await setup(ctx, ENV, fetchImpl)

    expect(rpc.definition).toBe(SETTINGS_RPC)
    expect(SETTINGS_RPC.id).toBe('token-splitwise')
    expect(SETTINGS_RPC.methods.reload.input).toEqual({
      type: 'object',
      additionalProperties: false,
    })
  })

  test('the reload RPC re-reads the settings at once and answers without secrets', async () => {
    const { ctx, latest, rpc } = fakeContext()
    const { env } = tempDataHome()
    const { fetchImpl } = stubFetch((request) =>
      modelList(
        request.url.startsWith('https://saved.test')
          ? ['s1/model-a', 's2/model-b']
          : []
      )
    )

    await setup(ctx, env, fetchImpl, 60_000)
    expect(await rpc.reload?.()).toEqual({
      status: 'not_configured',
      models: 0,
      reason: 'no server URL is set',
    })

    saveSettings(env, { url: 'https://saved.test' })
    expect(await rpc.reload?.()).toEqual({
      status: 'no_key',
      models: 0,
      reason:
        'no API key is set (add one in /splitwise → Settings); the Token Splitwise provider was not added',
    })

    saveSettings(env, {
      url: 'https://saved.test',
      apiKey: KEY,
      sessionToken: SESSION,
    })
    const ready = await rpc.reload?.()
    expect(ready).toEqual({ status: 'ready', models: 2 })
    expect(JSON.stringify(ready)).not.toContain(KEY)
    expect(latest()[0]?.models).toHaveLength(2)
  })

  test('the reload RPC reports why the models could not be listed', async () => {
    const { ctx, rpc } = fakeContext()
    const { fetchImpl } = stubFetch(() =>
      Response.json({ error: { message: `bad key ${KEY}` } }, { status: 401 })
    )

    await setup(ctx, ENV, fetchImpl, 60_000)

    expect(await rpc.reload?.()).toEqual({
      status: 'refresh_failed',
      models: 0,
      reason:
        'GET /v1/models returned HTTP 401 (check the API key in /splitwise → Settings)',
    })
  })

  test('the theme RPC PUTs a valid report with the session token, and drops garbage', async () => {
    const { ctx, rpc } = fakeContext()
    const { fetchImpl, requests } = stubFetch((request) =>
      request.method === 'PUT' ? Response.json({}) : modelList([])
    )
    await setup(ctx, ENV, fetchImpl, 60_000)

    await rpc.theme?.({ theme: 'nord', mode: 'dark', token: 'x' })
    await rpc.theme?.({ theme: 'nord', mode: 'dark' })

    const puts = requests.filter((request) => request.method === 'PUT')
    expect(puts).toHaveLength(1)
    expect(puts[0]?.url).toBe('https://splitwise.test/api/me/preferences')
    expect(puts[0]?.headers.get('Authorization')).toBe(`Bearer ${SESSION}`)
    expect(await puts[0]?.json()).toEqual({
      theme: 'nord',
      mode: 'dark',
      source: 'gui',
    })
  })

  test('serves the RPC before the first GET /v1/models answers, as OpenCode calls it before setup settles', async () => {
    const { ctx, rpc, latest } = fakeContext()
    let answerFirst: (response: Response) => void = () => {}
    let listed = 0
    const { fetchImpl, requests } = stubFetch((request) => {
      if (request.method === 'PUT') return Response.json({})
      if (++listed > 1) return modelList(['s1/model-a', 's2/model-b'])
      return new Promise((resolve) => (answerFirst = resolve))
    })
    const started = setup(ctx, ENV, fetchImpl, 60_000)
    await waitFor(() => listed === 1)

    expect(await rpc.theme?.({ theme: 'nord', mode: 'dark' })).toEqual({})
    expect(await rpc.dashboard?.({})).toEqual({
      url: 'https://splitwise.test/',
    })
    expect((await rpc.toasts?.({}))?.toasts).toEqual([])
    expect(requests.filter((r) => r.method === 'PUT')).toHaveLength(1)
    const reloaded = rpc.reload?.()
    await Bun.sleep(10)
    expect(listed).toBe(1)

    answerFirst(modelList(['s1/model-a']))
    await started
    expect(await reloaded).toEqual({ status: 'ready', models: 2 })
    expect(latest()[0]?.models).toHaveLength(2)
  })

  test('the theme RPC sends nothing without a session token', async () => {
    const { ctx, rpc } = fakeContext()
    const { fetchImpl, requests } = stubFetch(() => modelList([]))
    const { TOKEN_SPLITWISE_SESSION_TOKEN: _session, ...env } = ENV
    await setup(ctx, env, fetchImpl, 60_000)

    expect(await rpc.theme?.({ theme: 'nord', mode: 'dark' })).toEqual({})
    expect(requests.filter((request) => request.method === 'PUT')).toHaveLength(
      0
    )
  })

  test('the dashboard RPC takes no input', () => {
    expect(SETTINGS_RPC.methods.dashboard.input).toEqual({
      type: 'object',
      additionalProperties: false,
    })
  })

  test('the dashboard RPC answers the server origin and a slash, and no secret', async () => {
    const { ctx, rpc } = fakeContext()
    const { env } = tempDataHome()
    const { fetchImpl } = stubFetch(() => modelList([]))
    saveSettings(env, {
      url: 'https://saved.test',
      apiKey: KEY,
      sessionToken: SESSION,
    })
    await setup(ctx, env, fetchImpl, 60_000)

    const answer = await rpc.dashboard?.({})

    expect(answer).toEqual({ url: 'https://saved.test/' })
    expect(JSON.stringify(answer)).not.toContain(KEY)
    expect(JSON.stringify(answer)).not.toContain(SESSION)
  })

  test('the dashboard RPC answers the origin even when a secret is refused', async () => {
    const { ctx, rpc } = fakeContext()
    const { fetchImpl } = stubFetch(() => modelList([]))
    await setup(
      ctx,
      { ...ENV, TOKEN_SPLITWISE_API_KEY: 'not-a-proxy-key' },
      fetchImpl,
      60_000
    )

    expect(await rpc.dashboard?.({})).toEqual({
      url: 'https://splitwise.test/',
    })
  })

  test('the flow RPCs take a known command, an answer by flow and seq, and a flow to cancel', () => {
    const { flowStart, flowAnswer, flowCancel } = SETTINGS_RPC.methods
    expect(flowStart.input.properties.command.enum).toEqual([
      'borrow',
      'lend',
      'splitwise',
      'friends',
    ])
    expect(flowStart.input.required).toEqual(['command'])
    expect(flowAnswer.input.required).toEqual(['flow', 'seq', 'answer'])
    expect(flowAnswer.input.properties.answer.anyOf).toEqual([
      { type: 'integer', minimum: 0 },
      { type: 'boolean' },
      { type: 'string', maxLength: 1000 },
      { type: 'null' },
    ])
    expect(flowCancel.input.required).toEqual(['flow'])
    for (const method of [flowStart, flowAnswer, flowCancel])
      expect(method.input.additionalProperties).toBe(false)
  })

  test('flowStart and flowAnswer declare a refused error; flowCancel never refuses', () => {
    const { flowStart, flowAnswer, flowCancel } = SETTINGS_RPC.methods
    // OpenCode checks a declared error's data against its schema; JSON Schema has no undefined.
    expect(flowStart.errors).toEqual({ refused: { type: 'null' } })
    expect(flowAnswer.errors).toEqual({ refused: { type: 'null' } })
    expect(flowCancel).not.toHaveProperty('errors')
  })

  test('a refused flow request is answered with the declared error, echoing none of it', async () => {
    const { ctx, rpc } = fakeContext()
    const { fetchImpl } = stubFetch((request) =>
      new URL(request.url).pathname === '/api/friend-requests'
        ? Response.json({ items: [], next_cursor: null })
        : modelList([])
    )
    await setup(ctx, ENV, fetchImpl, 60_000)
    const refused = { type: 'refused', message: expect.any(String), data: null }

    await expect(
      rpc.flowStart?.({ command: 'toString' }, declared())
    ).rejects.toEqual(refused)
    const menu = (await rpc.flowStart?.(
      { command: 'friends' },
      declared()
    )) as { flow: string; seq: number }
    const answer = rpc.flowAnswer?.(
      { flow: menu.flow, seq: menu.seq + 1, answer: 'zq'.repeat(9) },
      declared()
    )
    await expect(answer).rejects.toEqual(refused)
    expect(JSON.stringify(await answer?.catch((error) => error))).not.toContain(
      'zq'
    )
  })

  test('the flow RPCs are registered, run a command and stop with the plugin', async () => {
    const { ctx, rpc } = fakeContext()
    const { fetchImpl, requests } = stubFetch((request) =>
      new URL(request.url).pathname === '/api/friend-requests'
        ? Response.json({ items: [], next_cursor: null })
        : modelList([])
    )
    const stop = await setup(ctx, ENV, fetchImpl, 60_000)

    const first = (await rpc.flowStart?.({ command: 'friends' })) as {
      flow: string
      seq: number
      step: { title: string }
    }
    expect(first.step.title).toBe('Friends')
    expect(JSON.stringify(first)).not.toContain(SESSION)
    expect(await rpc.flowCancel?.({ flow: first.flow })).toEqual({})
    expect(
      await rpc.flowAnswer?.({ flow: first.flow, seq: first.seq, answer: 0 })
    ).toMatchObject({ done: true })

    const second = (await rpc.flowStart?.({ command: 'friends' })) as {
      flow: string
      seq: number
    }
    stop?.()
    const sent = requests.length
    expect(
      await rpc.flowAnswer?.({ flow: second.flow, seq: second.seq, answer: 0 })
    ).toMatchObject({ done: true })
    expect(requests).toHaveLength(sent)
  })

  test('a flow RPC ends its flow when its call is aborted', async () => {
    const { ctx, rpc } = fakeContext()
    let release: () => void = () => {}
    const held = new Promise<void>((resolve) => (release = resolve))
    const { fetchImpl } = stubFetch(async (request) => {
      if (new URL(request.url).pathname !== '/api/friend-requests')
        return modelList([])
      await held
      return Response.json({ items: [], next_cursor: null })
    })
    await setup(ctx, ENV, fetchImpl, 60_000)
    const gone = new AbortController()

    const starting = rpc.flowStart?.(
      { command: 'friends' },
      declared(gone.signal)
    )
    await Bun.sleep(5)
    gone.abort()

    expect(
      await Promise.race([starting, Bun.sleep(50).then(() => 'still waiting')])
    ).toEqual({ done: true, toasts: [] })
    release()
  })

  test('a write that lands after its flow was cancelled is shown through the feed', async () => {
    const { ctx, rpc } = fakeContext()
    const carol = { id: 'u_carol', handle: 'carol', display_name: 'Carol' }
    const fromCarol = {
      id: 'fr_1',
      from: carol,
      to: { id: 'u_alice', handle: 'alice', display_name: 'Alice' },
      status: 'pending',
      created_at: '2026-12-01T00:00:00Z',
    }
    let release: () => void = () => {}
    const held = new Promise<void>((resolve) => (release = resolve))
    const { fetchImpl } = stubFetch(async (request) => {
      const url = new URL(request.url)
      if (url.pathname === '/api/friend-requests/fr_1/accept') {
        await held
        return Response.json(fromCarol)
      }
      if (url.pathname !== '/api/friend-requests') return modelList([])
      return Response.json({
        items:
          url.searchParams.get('direction') === 'incoming' ? [fromCarol] : [],
        next_cursor: null,
      })
    })
    await setup(ctx, ENV, fetchImpl, 60_000)
    type Step = { flow: string; seq: number }
    const next = async (reply: Step, answer: number) =>
      (await rpc.flowAnswer?.({ ...reply, answer })) as Step

    const menu = (await rpc.flowStart?.({ command: 'friends' })) as Step
    const decision = await next(await next(menu, 0), 0)
    const accepting = next(decision, 0)
    await Bun.sleep(5)
    await rpc.flowCancel?.({ flow: decision.flow })
    expect(await accepting).toMatchObject({ done: true })
    release()

    await waitFor(() => rpc.emitted.length > 0)
    expect(rpc.emitted).toEqual([
      [
        'toast',
        {
          seq: expect.any(Number),
          title: 'Friend requests',
          message: 'You and Carol are now friends.',
          variant: 'success',
        },
      ],
    ])
  })

  test('opening /borrow and ending it each reload the model list at once, not at the next refresh', async () => {
    const { ctx, rpc, latest } = fakeContext()
    let ids = ['s1/model-a']
    const { fetchImpl, requests } = stubFetch((request) =>
      new URL(request.url).pathname.startsWith('/api/')
        ? Response.json({ items: [], next_cursor: null })
        : modelList(ids)
    )
    await setup(ctx, ENV, fetchImpl, 60_000)
    const listed = () =>
      requests.filter((request) => request.url.endsWith('/v1/models')).length
    expect(listed()).toBe(1)

    ids = ['s1/model-a', 's2/model-b']
    expect(await rpc.flowStart?.({ command: 'borrow' })).toMatchObject({
      done: true,
    })

    await waitFor(() => latest()[0]?.models.length === 2)
    await waitFor(() => listed() === 3)
  })

  test('the dashboard RPC answers nothing while no server URL is set', async () => {
    const { ctx, rpc } = fakeContext()
    const { env } = tempDataHome()
    const { fetchImpl } = stubFetch(() => modelList([]))
    await setup(ctx, env, fetchImpl, 60_000)

    expect(await rpc.dashboard?.({})).toEqual({})
  })

  test('the toasts RPC gives a window the current config warnings, and emits a new one', async () => {
    const { ctx, rpc } = fakeContext()
    const { env } = tempDataHome()
    saveSettings(env, { url: 'https://saved.test' })
    const { fetchImpl } = stubFetch(() => modelList([]))
    await setup(ctx, env, fetchImpl, 60_000)

    const first = await rpc.toasts?.({})
    expect(
      first?.toasts.map(({ variant, message }) => [variant, message])
    ).toEqual([
      [
        'warning',
        'No API key is set (add one in /splitwise → Settings); the Token Splitwise provider was not added',
      ],
    ])
    expect(rpc.emitted).toEqual([])

    saveSettings(env, { url: 'https://other.test' })
    await rpc.reload?.()
    const [[name, emitted] = []] = rpc.emitted
    expect(rpc.emitted).toHaveLength(1)
    expect(name).toBe('toast')
    expect(await rpc.toasts?.({ after: first?.seq })).toEqual({
      seq: emitted?.seq ?? 0,
      toasts: emitted ? [emitted] : [],
    })
  })

  test('several setups in one process open one event stream, only once a window asks', async () => {
    const { fetchImpl, requests } = stubFetch((request) => {
      const path = new URL(request.url).pathname
      if (path === '/api/notifications')
        return Response.json({ items: [], next_cursor: null })
      if (path === '/api/events')
        return new Response(
          new ReadableStream({ pull: () => new Promise(() => {}) }),
          {
            headers: { 'Content-Type': 'text/event-stream' },
          }
        )
      return modelList([])
    })
    const feed = createFeed(fetchImpl)
    const contexts = [fakeContext(), fakeContext(), fakeContext()]
    for (const { ctx } of contexts)
      await setup(ctx, ENV, fetchImpl, 60_000, feed)
    const streams = () => requests.filter((r) => r.url.endsWith('/api/events'))
    await Bun.sleep(20)
    expect(streams()).toHaveLength(0)

    for (const { rpc } of contexts) await rpc.toasts?.({})
    await waitFor(() => streams().length === 1)
    await Bun.sleep(20)
    expect(streams()).toHaveLength(1)

    stops.splice(0).forEach((stop) => stop())
    expect(streams()[0]?.signal.aborted).toBe(true)
  })

  test('still starts when the reload RPC cannot be registered', async () => {
    const { ctx, added } = fakeContext()
    const { fetchImpl } = stubFetch(() => modelList([]))
    const broken: PluginContext = {
      ...ctx,
      rpc: {
        register: async () => {
          throw new Error('rpc unavailable')
        },
      },
    }

    await setup(broken, ENV, fetchImpl)

    expect(added).toHaveLength(1)
    expect(warnSpy.mock.calls).toEqual([
      [
        '[token-splitwise] could not register the settings reload; restart OpenCode after changing settings',
      ],
    ])
  })

  test('the default export is a plugin with id token-splitwise', () => {
    expect(plugin.id).toBe('token-splitwise')
    expect(typeof plugin.setup).toBe('function')
  })
})

describe('model capabilities', () => {
  const OPENCODE_DEFAULTS = {
    capabilities: { tools: true, input: ['text', 'image'], output: ['text'] },
    limit: { context: 200_000, output: 32_000 },
  }

  async function addedModels(data: Record<string, unknown>[]) {
    const { ctx, added } = fakeContext()
    const { fetchImpl } = stubFetch(() =>
      Response.json({ object: 'list', data })
    )
    await setup(ctx, ENV, fetchImpl)
    return added[0]?.models.map(({ capabilities, limit }) => ({
      capabilities,
      limit,
    }))
  }

  test('maps a known model onto its tool flag, input modalities and limits', async () => {
    expect(
      await addedModels([
        {
          id: 's1/gpt-5',
          capabilities: {
            tools: false,
            image_input: true,
            context_tokens: 400_000,
            max_output_tokens: 128_000,
          },
        },
      ])
    ).toEqual([
      {
        capabilities: {
          tools: false,
          input: ['text', 'image'],
          output: ['text'],
        },
        limit: { context: 400_000, output: 128_000 },
      },
    ])
  })

  test('leaves image out of the input when the model takes no images', async () => {
    expect(
      await addedModels([
        {
          id: 's1/deepseek-chat',
          capabilities: {
            tools: true,
            image_input: false,
            context_tokens: 128_000,
            max_output_tokens: 8_192,
          },
        },
      ])
    ).toEqual([
      {
        capabilities: { tools: true, input: ['text'], output: ['text'] },
        limit: { context: 128_000, output: 8_192 },
      },
    ])
  })

  test('keeps the defaults for a model the server does not know', async () => {
    expect(await addedModels([{ id: 's1/custom' }])).toEqual([
      OPENCODE_DEFAULTS,
    ])
  })

  test('keeps the default of each field the server leaves out', async () => {
    expect(
      await addedModels([
        { id: 's1/a', capabilities: { context_tokens: 64_000 } },
        { id: 's2/b', capabilities: { image_input: false } },
        { id: 's3/c', capabilities: {} },
      ])
    ).toEqual([
      { ...OPENCODE_DEFAULTS, limit: { context: 64_000, output: 32_000 } },
      {
        ...OPENCODE_DEFAULTS,
        capabilities: { tools: true, input: ['text'], output: ['text'] },
      },
      OPENCODE_DEFAULTS,
    ])
  })

  test('treats a bad value as absent for that field only', async () => {
    const bad = [
      { tools: 'false', image_input: 0, max_output_tokens: 4_096 },
      { tools: null, image_input: 'no', context_tokens: 0 },
      { context_tokens: -1, max_output_tokens: 1.5 },
      { context_tokens: '128000', max_output_tokens: 2 ** 53 },
      { context_tokens: [128_000], max_output_tokens: { n: 1 } },
    ]
    const models = await addedModels([
      ...bad.map((capabilities, index) => ({
        id: `s${index}/m`,
        capabilities,
      })),
      { id: 'x/null', capabilities: null },
      { id: 'x/array', capabilities: [true, false, 1, 1] },
      { id: 'x/string', capabilities: 'tools' },
    ])
    expect(models).toEqual([
      { ...OPENCODE_DEFAULTS, limit: { context: 200_000, output: 4_096 } },
      ...Array.from({ length: 7 }, () => OPENCODE_DEFAULTS),
    ])
  })

  test("reloads the provider when a model's capabilities change", async () => {
    const { ctx, added } = fakeContext()
    let capabilities: Record<string, unknown> = {}
    const { fetchImpl } = stubFetch(() =>
      Response.json({
        object: 'list',
        data: [{ id: 's1/gpt-5', capabilities }],
      })
    )

    await setup(ctx, ENV, fetchImpl, 1)
    capabilities = {
      tools: true,
      image_input: false,
      context_tokens: 400_000,
      max_output_tokens: 128_000,
    }
    await waitFor(() => added.length === 2)

    expect(added[0]?.models[0]?.limit).toEqual(OPENCODE_DEFAULTS.limit)
    expect(added[1]?.models[0]?.limit).toEqual({
      context: 400_000,
      output: 128_000,
    })
    expect(added[1]?.models[0]?.capabilities.input).toEqual(['text'])
  })
})

describe('parseModelList', () => {
  const listed = (id: string, name = id, borrowed = false) => ({
    id,
    name,
    capabilities: {
      tools: true,
      image_input: true,
      context_tokens: 200_000,
      max_output_tokens: 32_000,
    },
    ...(borrowed && { borrowed: true as const }),
  })

  test('skips invalid and duplicate ids and counts them', () => {
    const result = parseModelList({
      object: 'list',
      data: [
        { id: 'share_1/model-a' },
        { id: 'share_1/model-a' },
        { id: 'share_1/model#fast' },
        { id: '' },
        { id: 42 },
        null,
        { id: `x/${'a'.repeat(300)}` },
        { id: 'prov_2/model-b' },
      ],
    })
    expect(result).toEqual({
      ok: true,
      models: [listed('share_1/model-a'), listed('prov_2/model-b')],
      skipped: 6,
    })
  })

  test(`caps the list at ${MAX_MODELS} models`, () => {
    const data = Array.from({ length: MAX_MODELS + 5 }, (_, index) => ({
      id: `s/m${index}`,
    }))
    const result = parseModelList({ object: 'list', data })
    if (!result.ok) throw new Error(result.reason)
    expect(result.models).toHaveLength(MAX_MODELS)
    expect(result.skipped).toBe(5)
  })

  test('accepts an empty list', () => {
    expect(parseModelList({ object: 'list', data: [] })).toEqual({
      ok: true,
      models: [],
      skipped: 0,
    })
  })

  test('strips and bounds hostile provider names and handles', () => {
    const result = parseModelList({
      object: 'list',
      data: [
        {
          id: 's1/gpt-5',
          owned_by: 'b\u200bob\r\n',
          provider_display_name: `\u202eEvil\u0000\n\x1b[2J${'x'.repeat(100)}`,
          own: false,
        },
        {
          id: 's2/gpt-5',
          owned_by: 'a'.repeat(1000),
          provider_display_name: 'OpenAI',
          own: false,
        },
      ],
    })
    expect(result).toEqual({
      ok: true,
      models: [
        listed('s1/gpt-5', `gpt-5 · bob's Evil [2J${'x'.repeat(55)}…`, true),
        listed('s2/gpt-5', `gpt-5 · ${'a'.repeat(31)}…'s OpenAI`, true),
      ],
      skipped: 0,
    })
  })

  test('names a model by its id when the provider fields are missing or invalid', () => {
    const data = [
      { id: 's1/a', own: true },
      { id: 's2/b', provider_display_name: 42, own: true },
      { id: 's3/c', provider_display_name: '\u200b\n ', own: true },
      { id: 's4/d', provider_display_name: 'OpenAI', own: 'yes' },
      { id: 's5/e', provider_display_name: 'OpenAI', own: false },
      {
        id: 's6/f',
        provider_display_name: 'OpenAI',
        owned_by: ['bob'],
        own: false,
      },
      { id: 's7/', provider_display_name: 'OpenAI', own: true },
    ]
    expect(parseModelList({ object: 'list', data })).toEqual({
      ok: true,
      models: data.map(({ id, own }) => listed(id, id, own === false)),
      skipped: 0,
    })
  })

  test('rejects bodies that are not an OpenAI model list', () => {
    for (const body of [
      null,
      [],
      'list',
      { object: 'list' },
      { object: 'page', data: [] },
    ]) {
      expect(parseModelList(body)).toEqual({
        ok: false,
        reason: 'GET /v1/models returned an unexpected body',
      })
    }
  })
})
