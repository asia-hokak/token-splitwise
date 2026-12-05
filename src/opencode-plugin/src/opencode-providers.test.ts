import { describe, expect, test } from 'bun:test'
import { createHash } from 'node:crypto'
import { lend } from './lend'
import {
  ENV,
  KEY,
  type OpenCodeLists,
  SESSION,
  fakeContext,
  posts,
  stubFetch,
} from './test-support'
import { runCommand } from './tui'

const ANTHROPIC_KEY = `${KEY}-anthropic`
const LITERAL_KEY = `${KEY}-literal`
const STORED_KEY = `${KEY}-stored`
const COPILOT_ACCESS = `${KEY}-copilot`
const GO_KEY = `${KEY}-go`
const REFRESH = `${KEY}-refresh`
const ACCOUNT = `${KEY}-account`
const EMAIL = 'bob@example.test'
const EXPIRES = Date.now() + 3_600_000
// A JWT shaped like OpenAI's (alg none): only its claims matter to the plugin.
const jwt = (claims: object) =>
  [{ alg: 'none' }, claims]
    .map((part) => Buffer.from(JSON.stringify(part)).toString('base64url'))
    .concat(KEY)
    .join('.')
const CODEX_ACCESS = jwt({
  'https://api.openai.com/auth': { chatgpt_account_id: `${KEY}-claim` },
})
const COMPATIBLE = '@opencode/ai/providers/openai-compatible'
const ORIGIN = 'https://splitwise.test'
// The account keep-fresh remembers a login for: a hash, never the session token itself.
const OWNER = createHash('sha256')
  .update(`${ORIGIN}/api\n${SESSION}`)
  .digest('hex')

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
    access: CODEX_ACCESS,
    refresh: REFRESH,
    expires: EXPIRES,
    metadata: { accountID: ACCOUNT, email: EMAIL },
  }),
  credential('github-copilot', {
    type: 'oauth',
    methodID: 'device',
    access: COPILOT_ACCESS,
    refresh: COPILOT_ACCESS,
    expires: 0,
  }),
  credential('opencode-go', { type: 'key', key: GO_KEY }),
  credential('opencode', {
    type: 'oauth',
    methodID: 'device',
    access: REFRESH,
    refresh: REFRESH,
    expires: EXPIRES,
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
  {
    ...firstParty(
      'opencode-go',
      'OpenCode Go',
      'https://opencode.ai/inference/go/openai/v1'
    ),
    package: COMPATIBLE,
  },
  custom('token-splitwise', 'Token Splitwise', {
    baseURL: `${ORIGIN}/v1`,
    apiKey: KEY,
  }),
  custom('token-splitwise-borrowed', 'Borrowed (Token Splitwise)', {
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
  model('openai', 'gpt-old', { enabled: false }),
  model('github-copilot', 'gpt-c', {
    package: `${COMPATIBLE}-responses`,
  }),
  model('github-copilot', 'claude-c', {
    package: '@opencode/ai/providers/anthropic',
  }),
  model('github-copilot', 'gemini-c', { package: COMPATIBLE }),
  model('github-copilot', 'odd-c', {
    package: '@opencode/ai/providers/google',
  }),
  model('opencode', 'zen-model'),
  model('opencode-go', 'go-chat', { package: COMPATIBLE }),
  model('opencode-go', 'go-responses', {
    package: '@opencode/ai/providers/openai/responses',
  }),
  model('opencode-go', 'go-messages', {
    package: '@opencode/ai/providers/anthropic',
  }),
  model('opencode-go', 'go-gemini', {
    package: '@opencode/ai/providers/google',
  }),
  model('opencode-go', 'go-embed', {
    type: 'embedding',
    package: `${COMPATIBLE}/embeddings`,
  }),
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
    subscription: body.subscription === true,
    credential_type: body.credential_type ?? 'api_key',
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
  test('lists API keys and subscription sign-ins the server can serve, and the rest under their own heading with the reason', async () => {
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
        title: 'OpenAI',
        description: 'chatgpt_codex · 1 model',
        category: ready,
      },
      {
        title: 'GitHub Copilot',
        description: 'github_copilot · 3 models',
        category: ready,
      },
      {
        title: 'OpenCode Go',
        description: 'opencode_go · 3 models',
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
        title: 'OpenCode',
        description: 'account sign-in: add a Go key instead',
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
      'OpenCode',
      'Env var keys',
      undefined,
    ])

    expect(result.toasts).toEqual([
      {
        title: 'OpenCode',
        message:
          'Not shared from OpenCode: account sign-in: add a Go key instead.',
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
          'OpenCode has no API key or sign-in the server can use. Env var keys: add them on the dashboard.',
        variant: 'info',
      },
    ])
  })

  test('registers a ChatGPT Codex sign-in with its access token, expiry and account id only, and remembers it for keep-fresh', async () => {
    const result = await run([
      'Share a provider from OpenCode',
      'OpenAI',
      'Continue',
      true,
      undefined,
    ])

    expect(await body(result.creates[0])).toEqual({
      kind: 'chatgpt_codex',
      display_name: 'OpenAI',
      credential: CODEX_ACCESS,
      credential_type: 'oauth',
      credential_expires_at: new Date(EXPIRES).toISOString(),
      credential_account_id: ACCOUNT,
      subscription: true,
      models: ['gpt-a'],
      visibility: 'private',
    })
    expect(result.stored.get('keep-fresh')).toEqual({
      logins: [
        {
          origin: ORIGIN,
          owner: OWNER,
          provider: 'p-new',
          credential: 'cred_openai',
          expires: EXPIRES,
        },
      ],
    })
    expect(everythingShown(result)).not.toContain(KEY)
    expect(everythingShown(result)).not.toContain(EMAIL)
  })

  test.each([
    ['the top-level claim', { chatgpt_account_id: `${KEY}-top` }, `${KEY}-top`],
    [
      'the OpenAI auth claim',
      { 'https://api.openai.com/auth': { chatgpt_account_id: `${KEY}-auth` } },
      `${KEY}-auth`,
    ],
    [
      'the first organization',
      { organizations: [{ id: `${KEY}-org` }] },
      `${KEY}-org`,
    ],
  ])(
    'without a stored account id, the Codex account id comes from %s of the access token, as OpenCode reads it',
    async (_, claims, account) => {
      const codex = credential('openai', {
        type: 'oauth',
        methodID: 'chatgpt-headless',
        access: jwt(claims),
        refresh: REFRESH,
        expires: EXPIRES,
      })
      const result = await run(
        [
          'Share a provider from OpenCode',
          'OpenAI',
          'Continue',
          true,
          undefined,
        ],
        server(),
        { ...OPENCODE, credentials: [codex] }
      )

      expect((await body(result.creates[0])).credential_account_id).toBe(
        account
      )
    }
  )

  test('a Codex sign-in without an account id or an expiry is not shared', async () => {
    const codex = (value: object) =>
      credential('openai', {
        type: 'oauth',
        methodID: 'chatgpt-browser',
        refresh: REFRESH,
        ...value,
      })
    const reasons = async (value: object) => {
      const result = await run(
        ['Share a provider from OpenCode', undefined],
        server(),
        {
          ...OPENCODE,
          credentials: [codex(value)],
        }
      )
      return result.shown[1]?.options?.find(
        (option) => option.title === 'OpenAI'
      )?.description
    }

    expect(await reasons({ access: jwt({}), expires: EXPIRES })).toBe(
      'no ChatGPT account id'
    )
    expect(await reasons({ access: CODEX_ACCESS, expires: 0 })).toBe(
      'sign-in has no expiry'
    )
  })

  test('an expired Codex sign-in is not sent, and the user is told how to renew it', async () => {
    const expired = credential('openai', {
      type: 'oauth',
      methodID: 'chatgpt-browser',
      access: CODEX_ACCESS,
      refresh: REFRESH,
      expires: Date.now() - 60_000,
      metadata: { accountID: ACCOUNT, email: EMAIL },
    })
    const result = await run(
      ['Share a provider from OpenCode', 'OpenAI', undefined],
      server(),
      { ...OPENCODE, credentials: [expired] }
    )

    expect(result.toasts).toEqual([
      {
        title: 'OpenAI',
        message:
          'Not shared from OpenCode: sign-in expired: use a ChatGPT model in OpenCode once to renew it.',
        variant: 'info',
      },
    ])
    expect(result.creates).toEqual([])
    expect(result.stored.get('keep-fresh')).toBeUndefined()
  })

  test('registers GitHub Copilot with its access token, each model on the wire API OpenCode routes it to, and no base URL on the default endpoint', async () => {
    const result = await run([
      'Share a provider from OpenCode',
      'GitHub Copilot',
      'Continue',
      true,
      undefined,
    ])

    expect(await body(result.creates[0])).toEqual({
      kind: 'github_copilot',
      display_name: 'GitHub Copilot',
      credential: COPILOT_ACCESS,
      credential_type: 'oauth',
      subscription: true,
      models: ['gpt-c', 'claude-c', 'gemini-c'],
      wire_apis: {
        'gpt-c': 'responses',
        'claude-c': 'anthropic_messages',
        'gemini-c': 'chat_completions',
      },
      visibility: 'private',
    })
    expect(result.stored.get('keep-fresh')).toBeUndefined()
  })

  test('maps model ids named like Object.prototype members only to their own wire API', async () => {
    const ids = ['constructor', '__proto__', 'toString']
    const result = await run(
      [
        'Share a provider from OpenCode',
        'GitHub Copilot',
        'Continue',
        true,
        undefined,
      ],
      server(),
      {
        ...OPENCODE,
        models: [
          ...ids.map((id) =>
            model('github-copilot', id, { package: COMPATIBLE })
          ),
          model('github-copilot', 'valueOf', {
            package: '@opencode/ai/providers/google',
          }),
        ],
      }
    )

    const sent = await body(result.creates[0])
    expect(sent.models).toEqual(ids)
    expect(Object.entries(sent.wire_apis)).toEqual(
      ids.map((id) => [id, 'chat_completions'])
    )
  })

  test('sends a Copilot endpoint the server allows, and does not share one it refuses', async () => {
    const copilotAt = (baseURL: string) => ({
      ...OPENCODE,
      providers: PROVIDERS.map((provider) =>
        provider.id === 'github-copilot'
          ? firstParty('github-copilot', 'GitHub Copilot', baseURL)
          : provider
      ),
    })
    const business = await run(
      [
        'Share a provider from OpenCode',
        'GitHub Copilot',
        'Continue',
        true,
        undefined,
      ],
      server(),
      copilotAt('https://api.business.githubcopilot.com/')
    )
    expect((await body(business.creates[0])).base_url).toBe(
      'https://api.business.githubcopilot.com'
    )

    const enterprise = await run(
      ['Share a provider from OpenCode', undefined],
      server(),
      copilotAt('https://copilot-api.corp.example.test')
    )
    expect(
      enterprise.shown[1]?.options?.find(
        (option) => option.title === 'GitHub Copilot'
      )
    ).toMatchObject({
      description: 'Copilot endpoint not allowed',
      category: 'Not shared from OpenCode',
    })
  })

  test('registers an OpenCode Go key with each chat model on its wire API, leaving out Google and non-chat models', async () => {
    const result = await run([
      'Share a provider from OpenCode',
      'OpenCode Go',
      '[x] go-responses',
      'Continue',
      true,
      undefined,
    ])

    expect(await body(result.creates[0])).toEqual({
      kind: 'opencode_go',
      display_name: 'OpenCode Go',
      credential: GO_KEY,
      subscription: true,
      models: ['go-chat', 'go-messages'],
      wire_apis: {
        'go-chat': 'chat_completions',
        'go-messages': 'anthropic_messages',
      },
      visibility: 'private',
    })
    expect(
      result.shown
        .find((shown) => shown.title.startsWith('Models to share'))
        ?.options?.map((option) => option.title)
    ).toEqual([
      'Continue',
      '[x] go-chat',
      '[x] go-responses',
      '[x] go-messages',
    ])
  })

  test('the confirmation for a subscription says the login is shared, for Codex that it needs OpenCode running, and for Copilot how to revoke it', async () => {
    const codex = await run([
      'Share a provider from OpenCode',
      'OpenAI',
      'Continue',
      false,
    ])
    const subscription = [
      'Your subscription login will be shared.',
      "Your provider's terms may not allow sharing an account.",
    ]
    expect(codex.shown.find((shown) => shown.kind === 'confirm')).toMatchObject(
      {
        title: 'Register OpenAI?',
        message: [
          'OpenAI · chatgpt_codex · 1 model',
          'Base URL: the official API',
          'Visibility: private',
          ...subscription,
          'Borrowers can use it only while your OpenCode keeps the login fresh.',
        ].join('\n'),
      }
    )

    const copilot = await run([
      'Share a provider from OpenCode',
      'GitHub Copilot',
      'Continue',
      false,
    ])
    expect(
      copilot.shown.find((shown) => shown.kind === 'confirm')?.message
    ).toEndWith(
      [
        ...subscription,
        'This shares your GitHub sign-in until you revoke it on GitHub.',
      ].join('\n')
    )
    const go = await run([
      'Share a provider from OpenCode',
      'OpenCode Go',
      'Continue',
      false,
    ])
    expect(
      go.shown.find((shown) => shown.kind === 'confirm')?.message
    ).toEndWith(['Visibility: private', ...subscription].join('\n'))
    expect(
      everythingShown(codex) + everythingShown(copilot) + everythingShown(go)
    ).not.toContain(KEY)
    expect(codex.creates).toEqual([])
  })

  test('other sign-ins stay under Not shared with a short reason', async () => {
    const result = await run(
      ['Share a provider from OpenCode', undefined],
      server(),
      {
        ...OPENCODE,
        credentials: [
          credential('openai', {
            type: 'oauth',
            methodID: 'chatgpt-token-sharing',
            access: CODEX_ACCESS,
            refresh: REFRESH,
            expires: EXPIRES,
          }),
          credential('anthropic', {
            type: 'oauth',
            methodID: 'oauth',
            access: REFRESH,
            refresh: REFRESH,
            expires: EXPIRES,
          }),
          credential('github-copilot', {
            type: 'external',
            methodID: 'device',
          }),
        ],
      }
    )

    const reasons = Object.fromEntries(
      (result.shown[1]?.options ?? [])
        .filter((option) =>
          ['OpenAI', 'Anthropic', 'GitHub Copilot'].includes(option.title)
        )
        .map((option) => [option.title, option.description])
    )
    expect(reasons).toEqual({
      OpenAI: 'ChatGPT token sharing cannot be passed on',
      Anthropic: 'this login cannot be shared',
      'GitHub Copilot': 'this login cannot be shared',
    })
  })

  test.each([
    [
      400,
      {
        code: 'validation_failed',
        message: 'request validation failed',
        fields: {
          credential_account_id: `unknown account ${ACCOUNT}`,
          credential: `bad token ${CODEX_ACCESS}`,
        },
      },
    ],
    [502, { code: 'credential_rejected', message: `refused ${CODEX_ACCESS}` }],
  ])(
    'a refused Codex registration (%p) shows neither the token nor the account id',
    async (status, error) => {
      const result = await run(
        ['Share a provider from OpenCode', 'OpenAI', 'Continue', true],
        server([], () => Response.json({ error }, { status }))
      )

      expect(
        result.toasts.filter((toast) => toast.variant === 'error')
      ).toHaveLength(1)
      expect(everythingShown(result)).not.toContain(KEY)
      expect(result.stored.get('keep-fresh')).toBeUndefined()
    }
  )

  const CODEX_TWIN = {
    ...registered({
      kind: 'chatgpt_codex',
      display_name: 'OpenAI',
      models: ['gpt-a'],
      visibility: 'private',
      subscription: true,
      credential_type: 'oauth',
    }),
    id: 'p-old',
  }

  test('reusing a registered Codex provider says this sign-in will replace its own', async () => {
    const result = await run(
      ['Share a provider from OpenCode', 'OpenAI', undefined],
      server([CODEX_TWIN])
    )

    expect(
      result.shown.find((shown) => shown.title === 'Already registered')
    ).toMatchObject({
      message: `OpenAI (chatgpt_codex) is already on ${ORIGIN}. Use the existing one? This computer's ChatGPT sign-in will replace the one this provider has, and is kept fresh from here.`,
    })
  })

  test('reusing a registered Codex provider and then cancelling leaves its sign-in alone', async () => {
    const result = await run(
      ['Share a provider from OpenCode', 'OpenAI', true, undefined],
      server([CODEX_TWIN])
    )

    expect(result.creates).toEqual([])
    expect(result.stored.get('keep-fresh')).toBeUndefined()
  })

  test('reusing a registered Codex provider remembers it once shared, so keep-fresh sends the current sign-in', async () => {
    const result = await run(
      ['Share a provider from OpenCode', 'OpenAI', true, ...SHARE_FLOW],
      server([CODEX_TWIN])
    )

    expect(result.creates).toEqual([])
    const share = posts(result.requests).find((request) =>
      request.url.endsWith('/shares')
    )
    expect((await body(share)).provider_id).toBe('p-old')
    expect(result.stored.get('keep-fresh')).toEqual({
      logins: [
        {
          origin: ORIGIN,
          owner: OWNER,
          provider: 'p-old',
          credential: 'cred_openai',
        },
      ],
    })
  })
})
