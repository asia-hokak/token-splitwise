import {
  type Mock,
  afterEach,
  beforeEach,
  describe,
  expect,
  spyOn,
  test,
} from 'bun:test'
import plugin, {
  MAX_MODELS,
  type ModelInfo,
  type PluginContext,
  type ProviderInfo,
  parseModelList,
  setupProvider,
} from './server'

// Synthetic placeholders, not credentials.
const KEY = 'tsk_test_0123456789abcdef'
const SESSION = 'test-session-placeholder'
const ENV = {
  TOKEN_SPLITWISE_URL: 'https://splitwise.test/',
  TOKEN_SPLITWISE_API_KEY: KEY,
  TOKEN_SPLITWISE_SESSION_TOKEN: SESSION,
}

interface Added {
  info: ProviderInfo
  models: readonly ModelInfo[]
}

function fakeContext(options: Record<string, unknown> = {}) {
  const added: Added[] = []
  const ctx: PluginContext = {
    options,
    provider: {
      transform: async (callback) => {
        callback({ add: (input) => added.push(input) })
        return { dispose: async () => {} }
      },
    },
  }
  return { ctx, added }
}

function stubFetch(
  respond: (request: Request) => Response | Promise<Response>
) {
  const requests: Request[] = []
  // Bun's `typeof fetch` also requires `preconnect`, which the plugin never calls.
  const fetchImpl = (async (input: RequestInfo | URL, init?: RequestInit) => {
    const request = new Request(input, init)
    requests.push(request)
    return respond(request)
  }) as unknown as typeof fetch
  return { fetchImpl, requests }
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
  const printed = [warnSpy, logSpy, errorSpy]
    .flatMap((spy) => spy.mock.calls.flat())
    .join('\n')
  warnSpy.mockRestore()
  logSpy.mockRestore()
  errorSpy.mockRestore()
  expect(printed).not.toContain(KEY)
  expect(printed).not.toContain(SESSION)
  expect(printed).not.toContain('0123456789abcdef')
})

describe('setupProvider', () => {
  test('adds token-splitwise at <server>/v1 with the key and the listed models', async () => {
    const { ctx, added } = fakeContext()
    const { fetchImpl, requests } = stubFetch(() =>
      modelList(['01JD/claude-sonnet-4-5', 'prov_1/gpt-5'])
    )

    await setupProvider(ctx, ENV, fetchImpl)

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
        apiKey: KEY,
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

  test('still adds the provider without models when the server is unreachable', async () => {
    const { ctx, added } = fakeContext()
    const { fetchImpl } = stubFetch(() => {
      throw new TypeError(`connect ECONNREFUSED; Authorization: Bearer ${KEY}`)
    })

    await setupProvider(ctx, ENV, fetchImpl)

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

    await setupProvider(ctx, ENV, fetchImpl)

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

    await setupProvider(ctx, ENV, fetchImpl)

    expect(added[0]?.models).toEqual([])
    expect(warnSpy.mock.calls[0]?.[0]).toContain(
      'returned HTTP 401 (check TOKEN_SPLITWISE_API_KEY)'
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

    await setupProvider(ctx, ENV, fetchImpl)

    expect(added[0]?.models).toEqual([])
    expect(warnSpy.mock.calls[0]?.[0]).toContain(expected)
  })

  test('adds nothing and warns when the proxy key is missing', async () => {
    const { ctx, added } = fakeContext()
    const { fetchImpl, requests } = stubFetch(() => modelList([]))

    await setupProvider(
      ctx,
      { TOKEN_SPLITWISE_URL: 'https://splitwise.test' },
      fetchImpl
    )

    expect(requests).toHaveLength(0)
    expect(added).toHaveLength(0)
    expect(warnSpy.mock.calls[0]?.[0]).toContain(
      'TOKEN_SPLITWISE_API_KEY is not set'
    )
  })

  test('adds nothing, fetches nothing and does not throw when misconfigured', async () => {
    const { ctx, added } = fakeContext({ apiKey: KEY })
    const { fetchImpl, requests } = stubFetch(() => modelList([]))

    await setupProvider(ctx, ENV, fetchImpl)

    expect(requests).toHaveLength(0)
    expect(added).toHaveLength(0)
    expect(warnSpy.mock.calls[0]?.[0]).toContain(
      'not configured: unknown plugin option "apiKey"'
    )
  })

  test('the default export is a plugin with id token-splitwise', () => {
    expect(plugin.id).toBe('token-splitwise')
    expect(typeof plugin.setup).toBe('function')
  })
})

describe('parseModelList', () => {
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
      ids: ['share_1/model-a', 'prov_2/model-b'],
      skipped: 6,
    })
  })

  test(`caps the list at ${MAX_MODELS} models`, () => {
    const data = Array.from({ length: MAX_MODELS + 5 }, (_, index) => ({
      id: `s/m${index}`,
    }))
    const result = parseModelList({ object: 'list', data })
    if (!result.ok) throw new Error(result.reason)
    expect(result.ids).toHaveLength(MAX_MODELS)
    expect(result.skipped).toBe(5)
  })

  test('accepts an empty list', () => {
    expect(parseModelList({ object: 'list', data: [] })).toEqual({
      ok: true,
      ids: [],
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
