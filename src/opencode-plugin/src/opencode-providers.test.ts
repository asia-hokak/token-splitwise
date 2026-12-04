import { describe, expect, test } from 'bun:test'
import { lend } from './lend'
import {
  ENV,
  KEY,
  type OpenCodeLists,
  fakeContext,
  posts,
  stubFetch,
} from './test-support'
import { runCommand } from './tui'

const ANTHROPIC_KEY = `${KEY}-anthropic`
const LITERAL_KEY = `${KEY}-literal`
const STORED_KEY = `${KEY}-stored`
const ACCESS = `${KEY}-access`
const COMPATIBLE = '@opencode/ai/providers/openai-compatible'
const ORIGIN = 'https://splitwise.test'

// Shapes as OpenCode 2.4.4 answers them (from a sandboxed run with fake keys).
const credential = (integrationID: string, value: object) => ({
  id: `cred_${integrationID}`,
  integrationID,
  label: 'API key',
  active: true,
  value,
})
const CREDENTIALS = [
  credential('anthropic', { type: 'key', key: ANTHROPIC_KEY }),
  credential('openai', {
    type: 'oauth',
    methodID: 'chatgpt-browser',
    access: ACCESS,
    refresh: ACCESS,
    expires: 0,
  }),
  credential('github-copilot', {
    type: 'oauth',
    methodID: 'device',
    access: ACCESS,
    refresh: ACCESS,
    expires: 0,
  }),
  credential('custom-stored', { type: 'key', key: STORED_KEY }),
]
const firstParty = (id: string, name: string, baseURL: string) => ({
  id,
  integrationID: id,
  name,
  activation: 'auto',
  package: `@opencode/ai/providers/${id}`,
  settings: { baseURL },
})
const custom = (id: string, name: string, settings: object) => ({
  id,
  name,
  activation: 'enabled',
  package: COMPATIBLE,
  settings: { ...settings, provider: id },
})
const PROVIDERS = [
  firstParty('anthropic', 'Anthropic', 'https://api.anthropic.com/v1'),
  firstParty('openai', 'OpenAI', 'https://api.openai.com/v1'),
  firstParty(
    'github-copilot',
    'GitHub Copilot',
    'https://api.githubcopilot.com'
  ),
  {
    ...firstParty('opencode', 'OpenCode', 'https://opencode.ai/inference/v1'),
    package: COMPATIBLE,
    settings: { apiKey: 'public', baseURL: 'https://opencode.ai/inference/v1' },
  },
  custom('token-splitwise', 'Token Splitwise', {
    baseURL: `${ORIGIN}/v1`,
    apiKey: KEY,
  }),
  custom('custom-literal', 'Team GLM', {
    baseURL: 'https://llm.example.test/v1',
    apiKey: LITERAL_KEY,
  }),
  custom('custom-stored', 'Stored Key', {
    baseURL: 'https://stored.example.test/v1',
    apiKey: LITERAL_KEY,
  }),
  custom('custom-http', 'Plain HTTP', {
    baseURL: 'http://plain.example.test/v1',
    apiKey: LITERAL_KEY,
  }),
  custom('custom-nokey', 'No Key', {
    baseURL: 'https://nokey.example.test/v1',
  }),
]
const model = (providerID: string, id: string, extra: object = {}) => ({
  id,
  modelID: id,
  providerID,
  type: 'chat',
  name: id,
  enabled: true,
  ...extra,
})
const MODELS = [
  model('anthropic', 'claude-a'),
  model('anthropic', 'claude-b'),
  model('custom-literal', 'glm-5'),
  model('custom-literal', 'glm-5-air'),
  model('custom-literal', 'glm-5-fast', { modelID: 'glm-5' }),
  model('custom-literal', 'glm-embed', { type: 'embedding' }),
  model('custom-literal', 'glm-old', { enabled: false }),
  model('custom-stored', 'stored-model'),
  model('custom-http', 'http-model'),
  model('custom-nokey', 'nokey-model'),
  model('openai', 'gpt-a'),
]
const OPENCODE: OpenCodeLists = {
  credentials: CREDENTIALS,
  providers: PROVIDERS,
  models: MODELS,
}
const USER = { id: 'u-bob', handle: 'bob', display_name: 'Bob' }
const SHARE_FLOW = ['Bob', 'All models', '7 days', '', 'Right away', true]

function registered(body: Record<string, unknown>) {
  return {
    id: 'p-new',
    kind: body.kind,
    display_name: body.display_name,
    ...(typeof body.base_url === 'string' && { base_url: body.base_url }),
    models: (body.models as string[]).map((id) => ({ id })),
    visibility: body.visibility,
    subscription: false,
    credential_set: true,
    created_at: '2026-12-04T00:00:00Z',
  }
}

function server(
  existing: unknown[] = [],
  replyToCreate?: (body: Record<string, unknown>) => Response
) {
  return stubFetch(async (request) => {
    const path = new URL(request.url).pathname.replace(/^\/api/, '')
    if (request.method === 'GET') {
      const lists: Record<string, unknown[]> = {
        '/providers': existing,
        '/shares': [],
        '/share-requests': [],
        '/friends': [{ user: USER }],
        '/groups': [],
      }
      return Response.json({ items: lists[path] ?? [], next_cursor: null })
    }
    if (request.method === 'POST' && path === '/providers') {
      const body = (await request.clone().json()) as Record<string, unknown>
      return replyToCreate
        ? replyToCreate(body)
        : Response.json(registered(body), { status: 201 })
    }
    if (request.method === 'POST' && path === '/shares')
      return Response.json({ id: 's-1', status: 'active' }, { status: 201 })
    return Response.json({ error: { code: 'not_found' } }, { status: 404 })
  })
}

async function run(
  answers: (string | boolean | undefined)[],
  fixture = server(),
  opencode = OPENCODE
) {
  const fake = fakeContext(answers, async () => ({}), opencode)
  await runCommand(fake.ctx, ENV, fixture.fetchImpl, lend)
  const creates = posts(fixture.requests).filter((request) =>
    request.url.endsWith('/providers')
  )
  return { ...fake, requests: fixture.requests, creates }
}

async function body(request: Request | undefined) {
  if (request === undefined) throw new Error('no such request')
  return request.json()
}

function everythingShown(result: Awaited<ReturnType<typeof run>>): string {
  return JSON.stringify({ shown: result.shown, toasts: result.toasts })
}

describe('lend: share a provider from OpenCode', () => {
  test('lists API-key providers the server can serve, and the rest under their own heading with the reason', async () => {
    const result = await run(['Share a provider from OpenCode', undefined])

    const list = result.shown.find(
      (shown) => shown.title === 'Share which OpenCode provider?'
    )
    const ready = 'Ready to share'
    const not = 'Not shared from OpenCode'
    expect(
      list?.options?.map(({ title, description, category }) => ({
        title,
        description,
        category,
      }))
    ).toEqual([
      {
        title: 'Anthropic',
        description: 'anthropic · 2 models',
        category: ready,
      },
      {
        title: 'Team GLM',
        description: 'openai_compatible · llm.example.test · 2 models',
        category: ready,
      },
      {
        title: 'Stored Key',
        description: 'openai_compatible · stored.example.test · 1 model',
        category: ready,
      },
      {
        title: 'OpenAI',
        description: 'subscription login: not shared yet',
        category: not,
      },
      {
        title: 'Plain HTTP',
        description: 'needs an https base URL',
        category: not,
      },
      { title: 'No Key', description: 'no API key found', category: not },
      {
        title: 'Env var keys',
        description: 'add them on the dashboard',
        category: not,
      },
    ])
    expect(result.creates).toEqual([])
  })

  test('choosing a provider that cannot be shared explains why and offers the list again', async () => {
    const result = await run([
      'Share a provider from OpenCode',
      'OpenAI',
      'Env var keys',
      undefined,
    ])

    expect(result.toasts).toEqual([
      {
        title: 'OpenAI',
        message:
          'Not shared from OpenCode: subscription login: not shared yet.',
        variant: 'info',
      },
      {
        title: 'Env var keys',
        message: 'Not shared from OpenCode: add them on the dashboard.',
        variant: 'info',
      },
    ])
    expect(
      result.shown.filter(
        (shown) => shown.title === 'Share which OpenCode provider?'
      )
    ).toHaveLength(3)
    expect(result.creates).toEqual([])
  })

  test('registers a custom provider with its key, models and private visibility, then shares it', async () => {
    const result = await run([
      'Share a provider from OpenCode',
      'Team GLM',
      'Continue',
      true,
      ...SHARE_FLOW,
    ])

    expect(result.creates).toHaveLength(1)
    expect(await body(result.creates[0])).toEqual({
      kind: 'openai_compatible',
      display_name: 'Team GLM',
      base_url: 'https://llm.example.test/v1',
      credential: LITERAL_KEY,
      models: ['glm-5', 'glm-5-air'],
      visibility: 'private',
    })
    const share = posts(result.requests).find((request) =>
      request.url.endsWith('/shares')
    )
    expect(await body(share)).toMatchObject({
      provider_id: 'p-new',
      grantee: { type: 'user', id: 'u-bob' },
      models: ['glm-5', 'glm-5-air'],
    })
    expect(result.toasts.map((toast) => toast.title)).toEqual([
      'Provider registered',
      'Shared',
    ])
  })

  test('a first-party key goes without a base URL, and the stored OpenCode key wins over the config one', async () => {
    const anthropic = await run([
      'Share a provider from OpenCode',
      'Anthropic',
      'Continue',
      true,
      undefined,
    ])
    expect(await body(anthropic.creates[0])).toEqual({
      kind: 'anthropic',
      display_name: 'Anthropic',
      credential: ANTHROPIC_KEY,
      models: ['claude-a', 'claude-b'],
      visibility: 'private',
    })

    const stored = await run([
      'Share a provider from OpenCode',
      'Stored Key',
      'Continue',
      true,
      undefined,
    ])
    expect((await body(stored.creates[0])).credential).toBe(STORED_KEY)
  })

  test('unticking a model leaves it out, and Continue needs at least one', async () => {
    const result = await run([
      'Share a provider from OpenCode',
      'Anthropic',
      '[x] claude-a',
      '[x] claude-b',
      '[ ] claude-b',
      'Continue',
      true,
      undefined,
    ])

    const pickers = result.shown.filter((shown) =>
      shown.title.startsWith('Models to share')
    )
    expect(pickers.map((picker) => picker.title)).toEqual([
      'Models to share from Anthropic (2 of 2)',
      'Models to share from Anthropic (1 of 2)',
      'Models to share from Anthropic (0 of 2)',
      'Models to share from Anthropic (1 of 2)',
    ])
    expect(pickers[2]?.options?.[0]).toMatchObject({
      title: 'Continue',
      disabled: true,
    })
    expect(pickers[1]?.current).toBe('claude-a')
    expect((await body(result.creates[0])).models).toEqual(['claude-b'])
  })

  test('offers at most 100 models, all ticked', async () => {
    const many = Array.from({ length: 105 }, (_, i) =>
      model('custom-literal', `m-${String(i).padStart(3, '0')}`)
    )
    const result = await run(
      [
        'Share a provider from OpenCode',
        'Team GLM',
        'Continue',
        true,
        undefined,
      ],
      server(),
      { ...OPENCODE, models: many }
    )

    const sent = (await body(result.creates[0])).models as string[]
    expect(sent).toHaveLength(100)
    expect(sent.at(-1)).toBe('m-099')
    expect(
      result.shown.find((shown) => shown.title.startsWith('Models to share'))
        ?.title
    ).toBe('Models to share from Team GLM (100 of 100; 5 more not offered)')
  })

  test('the confirmation names everything that will be registered, and the key appears nowhere', async () => {
    const result = await run([
      'Share a provider from OpenCode',
      'Team GLM',
      'Continue',
      false,
    ])

    const confirm = result.shown.find((shown) => shown.kind === 'confirm')
    expect(confirm).toMatchObject({
      title: 'Register Team GLM?',
      message: [
        'Team GLM · openai_compatible · 2 models',
        'Base URL: https://llm.example.test/v1',
        'Visibility: private',
        `Your API key will be stored encrypted on ${ORIGIN}.`,
      ].join('\n'),
    })
    expect(result.creates).toEqual([])
    expect(everythingShown(result)).not.toContain(KEY)
  })

  test('an already registered provider is shared as it is, and the key is not sent again', async () => {
    const existing = registered({
      kind: 'openai_compatible',
      display_name: 'Team GLM',
      base_url: 'https://llm.example.test/v1/',
      models: ['glm-5'],
      visibility: 'friends',
    })
    const result = await run(
      ['Share a provider from OpenCode', 'Team GLM', true, ...SHARE_FLOW],
      server([{ ...existing, id: 'p-old' }])
    )

    expect(result.creates).toEqual([])
    const share = posts(result.requests).find((request) =>
      request.url.endsWith('/shares')
    )
    expect((await body(share)).provider_id).toBe('p-old')
    expect(
      result.shown.find((shown) => shown.title === 'Already registered')
    ).toMatchObject({
      message: `Team GLM (openai_compatible, https://llm.example.test/v1/) is already on ${ORIGIN}. Use the existing one?`,
    })
  })

  test.each([
    [
      400,
      {
        code: 'validation_failed',
        message: 'request validation failed',
        fields: { models: `unknown model glm-x; got ${LITERAL_KEY}` },
      },
    ],
    [500, { code: 'internal', message: `failed with ${LITERAL_KEY}` }],
  ])(
    'a refused registration (%p) shows what was wrong but never the key',
    async (status, error) => {
      const result = await run(
        ['Share a provider from OpenCode', 'Team GLM', 'Continue', true],
        server([], () => Response.json({ error }, { status }))
      )

      const failures = result.toasts.filter(
        (toast) => toast.variant === 'error'
      )
      expect(failures).toHaveLength(1)
      if (status === 400)
        expect(failures[0]?.message).toContain('models unknown model glm-x')
      expect(everythingShown(result)).not.toContain(KEY)
    }
  )

  test('says so when OpenCode cannot list its providers', async () => {
    const fake = fakeContext(['Share a provider from OpenCode'])
    const failing = {
      ...fake.ctx,
      client: {
        ...fake.ctx.client,
        credential: {
          list: async () => Promise.reject(new Error(LITERAL_KEY)),
        },
      },
    }
    await runCommand(failing, ENV, server().fetchImpl, lend)

    expect(fake.toasts).toEqual([
      {
        title: 'Token Splitwise',
        message:
          'OpenCode did not list its providers. Add the provider on the dashboard instead.',
        variant: 'error',
      },
    ])
  })

  test('ignores malformed OpenCode answers', async () => {
    const result = await run(['Share a provider from OpenCode'], server(), {
      credentials: [null, { integrationID: 'anthropic' }, 'x'],
      providers: [{ id: 3 }, null, { id: 'custom-x', package: COMPATIBLE }],
      models: [{}, null],
    })

    expect(result.toasts).toEqual([
      {
        title: 'Nothing to share from OpenCode',
        message:
          'OpenCode has no API key the server can use. Subscription logins are not shared yet; env var keys: add them on the dashboard.',
        variant: 'info',
      },
    ])
  })
})
