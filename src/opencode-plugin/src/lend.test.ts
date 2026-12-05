import { describe, expect, test } from 'bun:test'
import { lend } from './lend'
import {
  ENV,
  HOSTILE,
  LONGEST_NAME,
  columnsThrough,
  expectNeutralised,
  fakeContext,
  onePerPage,
  posts,
  stubFetch,
} from './test-support'
import { runCommand } from './tui'

const ESC = String.fromCharCode(0x1b)
const RLO = String.fromCharCode(0x202e)
const USER = { id: 'u-bob', handle: 'bob', display_name: 'Bob' }
const PROVIDER = {
  id: 'p-1',
  kind: 'anthropic',
  display_name: 'Work Claude',
  models: [{ id: 'claude-a', display_name: 'Claude A' }, { id: 'claude-b' }],
  visibility: 'friends',
  subscription: false,
  credential_set: true,
  created_at: '2026-12-01T00:00:00Z',
}
const TERMS = { ends_at: '2026-12-31T00:00:00Z', models: ['claude-a'] }
const SHARE = {
  id: 's-1',
  provider: { id: 'p-1', kind: 'anthropic', display_name: 'Work Claude' },
  lender: { id: 'u-me', handle: 'me', display_name: 'Me' },
  grantee: { type: 'user', id: 'u-bob', display_name: 'Bob' },
  status: 'active',
  approval_mode: 'auto',
  terms: TERMS,
  spent: { amount: '1.25', currency: 'USD' },
  requests_used: 3,
  created_at: '2026-12-01T00:00:00Z',
}
const REQUEST = {
  id: 'r-1',
  provider_id: 'p-1',
  requester: USER,
  owner: SHARE.lender,
  status: 'pending',
  terms: TERMS,
  message: 'for the hackathon',
  created_at: '2026-12-02T00:00:00Z',
}
const GROUP_REQUEST = { ...REQUEST, group: { id: 'g-1', name: 'Hackers' } }

interface Fixture {
  providers?: unknown[]
  shares?: unknown[]
  requests?: unknown[]
  friends?: unknown[]
  groups?: unknown[]
  paged?: boolean
  reply?: (request: Request) => Response
}

function server(fixture: Fixture = {}) {
  return stubFetch((request) => {
    const path = new URL(request.url).pathname.replace(/^\/api/, '')
    if (request.method === 'GET') {
      const lists: Record<string, unknown[] | undefined> = {
        '/providers': fixture.providers ?? [PROVIDER],
        '/shares': fixture.shares ?? [SHARE],
        '/share-requests': fixture.requests ?? [REQUEST],
        '/friends': fixture.friends ?? [
          {
            user: USER,
            since: '2026-01-01T00:00:00Z',
            net: { amount: '0', currency: 'USD' },
          },
        ],
        '/groups': fixture.groups ?? [],
      }
      const items = lists[path]
      if (items !== undefined)
        return fixture.paged
          ? onePerPage(request, items)
          : Response.json({ items, next_cursor: null })
    }
    if (fixture.reply) return fixture.reply(request)
    return Response.json(
      { error: { code: 'not_found', message: 'no route' } },
      { status: 404 }
    )
  })
}

describe('lend: share a provider', () => {
  test('creates the share with an idempotency key and the chosen terms', async () => {
    const { ctx, toasts } = fakeContext([
      'Share a provider',
      'Work Claude',
      'Bob',
      'Claude A',
      '7 days',
      '$12.50',
      'Ask first',
      true,
    ])
    const { fetchImpl, requests } = server({
      reply: () =>
        Response.json({ ...SHARE, approval_mode: 'ask' }, { status: 201 }),
    })

    await runCommand(ctx, ENV, fetchImpl, lend)

    const [create] = posts(requests)
    expect(create?.url).toBe('https://splitwise.test/api/shares')
    expect(create?.headers.get('Idempotency-Key')).toMatch(/^[0-9a-f-]{36}$/)
    const body = await create?.json()
    expect(body).toMatchObject({
      provider_id: 'p-1',
      grantee: { type: 'user', id: 'u-bob' },
      approval_mode: 'ask',
      models: ['claude-a'],
      usd_limit: { amount: '12.5', currency: 'USD' },
    })
    expect(Date.parse(body.ends_at) - Date.now()).toBeGreaterThan(
      6.9 * 86_400_000
    )
    expect(toasts).toEqual([
      {
        title: 'Shared',
        message: 'Bob can now ask for Work Claude.',
        variant: 'success',
      },
    ])
  })

  test('offers friends and groups from every page', async () => {
    const { ctx, shown } = fakeContext([
      'Share a provider',
      'Work Claude',
      undefined,
    ])
    const { fetchImpl } = server({
      friends: [
        { user: { ...USER, id: 'u-0', display_name: 'Ann' } },
        { user: USER },
      ],
      groups: [
        { id: 'g-0', name: 'Day Owls', member_count: 2 },
        { id: 'g-1', name: 'Night Owls', member_count: 3 },
      ],
      paged: true,
    })

    await runCommand(ctx, ENV, fetchImpl, lend)

    expect(shown[2]?.title).toBe('Share Work Claude with')
    expect(shown[2]?.options?.map((option) => option.title)).toEqual([
      'Ann',
      'Bob',
      'Day Owls',
      'Night Owls',
    ])
  })

  test('sends no usd_limit when the limit is left blank', async () => {
    const { ctx } = fakeContext([
      'Share a provider',
      'Work Claude',
      'Bob',
      'All models',
      '1 day',
      '',
      'Right away',
      true,
    ])
    const { fetchImpl, requests } = server({
      reply: () => Response.json(SHARE, { status: 201 }),
    })

    await runCommand(ctx, ENV, fetchImpl, lend)

    const body = await posts(requests)[0]?.json()
    expect(body.models).toEqual(['claude-a', 'claude-b'])
    expect(body).not.toHaveProperty('usd_limit')
  })

  test.each([
    ['Right away', 'Group Night Owls can now use Work Claude.'],
    ['Ask first', 'Group Night Owls can now ask for Work Claude.'],
  ])(
    'shares with a group (%p) and starts the toast with "Group"',
    async (approval, message) => {
      const { ctx, shown, toasts } = fakeContext([
        'Share a provider',
        'Work Claude',
        'Night Owls',
        'All models',
        '1 day',
        '',
        approval,
        true,
      ])
      const { fetchImpl, requests } = server({
        groups: [{ id: 'g-1', name: 'Night Owls', member_count: 3 }],
        reply: () => Response.json(SHARE, { status: 201 }),
      })

      await runCommand(ctx, ENV, fetchImpl, lend)

      const body = await posts(requests)[0]?.json()
      expect(body.grantee).toEqual({ type: 'group', id: 'g-1' })
      expect(shown.at(-1)?.message).toStartWith(
        'Share Work Claude with group Night Owls:'
      )
      expect(toasts).toEqual([{ title: 'Shared', message, variant: 'success' }])
    }
  )

  test.each(['abc', '0', '-5', '1.0000000001', '1e3'])(
    'rejects the USD limit %p before sending anything',
    async (limit) => {
      const { ctx, toasts } = fakeContext([
        'Share a provider',
        'Work Claude',
        'Bob',
        'Claude A',
        '7 days',
        limit,
      ])
      const { fetchImpl, requests } = server()

      await runCommand(ctx, ENV, fetchImpl, lend)

      expect(posts(requests)).toHaveLength(0)
      expect(toasts.map((toast) => toast.variant)).toEqual(['error'])
      expect(toasts[0]?.message).toContain('USD limit')
    }
  )

  test('lists a model by its id once when it has no display name', async () => {
    const { ctx, shown } = fakeContext([
      'Share a provider',
      'Work Claude',
      'Bob',
      undefined,
    ])
    const { fetchImpl } = server()

    await runCommand(ctx, ENV, fetchImpl, lend)

    expect(
      shown[3]?.options?.map(({ title, description }) => ({
        title,
        description,
      }))
    ).toEqual([
      { title: 'All models', description: '2 models' },
      { title: 'Claude A', description: 'claude-a' },
      { title: 'claude-b', description: undefined },
    ])
  })

  test('offers only model ids the contract accepts', async () => {
    const many = Array.from({ length: 101 }, (_, i) => ({ id: `m-${i}` }))
    const { ctx, shown } = fakeContext([
      'Share a provider',
      'Work Claude',
      'Bob',
      undefined,
    ])
    const { fetchImpl } = server({
      providers: [
        { ...PROVIDER, models: [...many, { id: '' }, { id: 'x'.repeat(129) }] },
      ],
    })

    await runCommand(ctx, ENV, fetchImpl, lend)

    const titles = shown[3]?.options?.map((option) => option.title) ?? []
    expect(titles).toHaveLength(101)
    expect(titles).not.toContain('All models')
  })

  test('sends nothing when the confirmation is cancelled', async () => {
    const { ctx, toasts } = fakeContext([
      'Share a provider',
      'Work Claude',
      'Bob',
      'Claude A',
      '7 days',
      '',
      'Right away',
      false,
    ])
    const { fetchImpl, requests } = server()

    await runCommand(ctx, ENV, fetchImpl, lend)

    expect(posts(requests)).toHaveLength(0)
    expect(toasts).toEqual([])
  })

  test('warns about a missing credential but still lets the lender share', async () => {
    const { ctx, shown, toasts } = fakeContext([
      'Share a provider',
      'Work Claude',
      'Bob',
      'Claude A',
      '7 days',
      '',
      'Right away',
      true,
    ])
    const { fetchImpl, requests } = server({
      providers: [{ ...PROVIDER, credential_set: false }],
      reply: () => Response.json(SHARE, { status: 201 }),
    })

    await runCommand(ctx, ENV, fetchImpl, lend)

    expect(shown[1]?.options?.[0]?.description).toContain(
      'credential missing — re-enter it in the dashboard'
    )
    const confirm = shown.at(-1)
    expect(confirm?.kind).toBe('confirm')
    expect(confirm?.message).toContain(
      'Its credential is missing — re-enter it in the dashboard'
    )
    expect(posts(requests)).toHaveLength(1)
    expect(toasts.map((toast) => toast.variant)).toEqual(['success'])
  })

  test('shows no credential warning when the credential is set', async () => {
    const { ctx, shown } = fakeContext([
      'Share a provider',
      'Work Claude',
      'Bob',
      'Claude A',
      '7 days',
      '',
      'Right away',
      false,
    ])
    const { fetchImpl } = server()

    await runCommand(ctx, ENV, fetchImpl, lend)

    const texts = [shown[1]?.options?.[0]?.description, shown.at(-1)?.message]
    expect(texts.join('\n')).not.toContain('credential')
  })

  test('marks only subscription providers in the share picker', async () => {
    const { ctx, shown } = fakeContext(['Share a provider', undefined])
    const { fetchImpl } = server({
      providers: [
        PROVIDER,
        { ...PROVIDER, id: 'p-2', subscription: true },
        { ...PROVIDER, id: 'p-3', subscription: true, credential_set: false },
        { ...PROVIDER, id: 'p-4', subscription: 'true' },
      ],
    })

    await runCommand(ctx, ENV, fetchImpl, lend)

    expect(shown[1]?.options?.map((option) => option.description)).toEqual([
      'anthropic · Claude A, claude-b',
      'subscription · anthropic · Claude A, claude-b',
      'credential missing — re-enter it in the dashboard · subscription',
      'anthropic · Claude A, claude-b',
    ])
  })

  test('shows a provider kind from the server as plain text', async () => {
    const { ctx, shown } = fakeContext(['Share a provider', undefined])
    const { fetchImpl } = server({
      providers: [{ ...PROVIDER, kind: HOSTILE }],
    })

    await runCommand(ctx, ENV, fetchImpl, lend)

    expectNeutralised(shown[1]?.options?.[0]?.description)
  })

  test('points to the dashboard when there is no provider to share', async () => {
    const { ctx, toasts } = fakeContext(['Share a provider'])
    const { fetchImpl } = server({ providers: [] })

    await runCommand(ctx, ENV, fetchImpl, lend)

    expect(toasts).toEqual([
      {
        title: 'Nothing to share',
        message: 'Register a provider on the dashboard first.',
        variant: 'info',
      },
    ])
  })

  test('shows the server validation message from the error envelope', async () => {
    const { ctx, toasts } = fakeContext([
      'Share a provider',
      'Work Claude',
      'Bob',
      'Claude A',
      '7 days',
      '',
      'Right away',
      true,
    ])
    const { fetchImpl } = server({
      reply: () =>
        Response.json(
          {
            error: {
              code: 'validation_failed',
              message: `ends_at${RLO} is in the past`,
            },
          },
          { status: 400 }
        ),
    })

    await runCommand(ctx, ENV, fetchImpl, lend)

    expect(toasts.map((toast) => toast.message)).toEqual([
      'The server rejected the request: ends_at is in the past',
    ])
  })
})

describe('lend: your shares', () => {
  test('finds a live share behind a page of revoked ones', async () => {
    const { ctx, shown } = fakeContext(['Your shares', undefined])
    const { fetchImpl } = server({
      shares: [{ ...SHARE, id: 's-0', status: 'revoked' }, SHARE],
      paged: true,
    })

    await runCommand(ctx, ENV, fetchImpl, lend)

    expect(
      shown[0]?.options?.find((o) => o.title === 'Your shares')?.description
    ).toBe('1 active, paused, scheduled or exhausted')
    expect(shown[1]?.title).toBe('Your shares')
    expect(shown[1]?.options?.map((option) => option.title)).toEqual([
      'Work Claude → Bob',
    ])
  })

  test('skips a share with a status this client does not know', async () => {
    const { ctx, shown } = fakeContext([undefined])
    const { fetchImpl } = server({
      shares: [SHARE, { ...SHARE, id: 's-3', status: 'archived' }],
    })

    await runCommand(ctx, ENV, fetchImpl, lend)

    expect(
      shown[0]?.options?.find((o) => o.title === 'Your shares')?.description
    ).toBe('1 active, paused, scheduled or exhausted')
  })

  test.each(['constructor', '__proto__', 'toString'])(
    'treats a share with status %p as unknown, not as an Object property',
    async (status) => {
      const { ctx, shown, toasts } = fakeContext([
        'Your shares',
        'Work Claude → Bob',
        undefined,
      ])
      const { fetchImpl } = server({ shares: [{ ...SHARE, status }] })

      await runCommand(ctx, ENV, fetchImpl, lend)

      expect(toasts.map((toast) => toast.message)).toEqual([
        'You are not sharing anything right now.',
      ])
      expect(shown).toHaveLength(1)
      expect(
        shown[0]?.options?.find((o) => o.title === 'Your shares')?.description
      ).toBe('0 active, paused, scheduled or exhausted')
    }
  )

  test('shows a request count that is not a number as ?', async () => {
    const { ctx, shown } = fakeContext([undefined])
    const { fetchImpl } = server({
      requests: { length: HOSTILE } as unknown as unknown[],
    })

    await runCommand(ctx, ENV, fetchImpl, lend)

    expect(
      shown[0]?.options?.find((o) => o.title === 'Requests for access')
        ?.description
    ).toBe('? waiting for you')
  })

  test('counts an exhausted share but not a revoked one', async () => {
    const { ctx, shown } = fakeContext([undefined])
    const { fetchImpl } = server({
      shares: [
        { ...SHARE, status: 'exhausted' },
        { ...SHARE, id: 's-2', status: 'revoked' },
      ],
    })

    await runCommand(ctx, ENV, fetchImpl, lend)

    expect(
      shown[0]?.options?.find((o) => o.title === 'Your shares')?.description
    ).toBe('1 active, paused, scheduled or exhausted')
  })

  test('offers only the actions the share status allows', async () => {
    const { ctx, shown } = fakeContext([
      'Your shares',
      'Work Claude → Bob',
      undefined,
    ])
    const { fetchImpl } = server({
      shares: [
        { ...SHARE, status: 'paused' },
        { ...SHARE, id: 's-2', status: 'revoked' },
      ],
    })

    await runCommand(ctx, ENV, fetchImpl, lend)

    expect(shown[1]?.options).toHaveLength(1)
    expect(shown[2]?.options?.map((option) => option.title)).toEqual([
      'Modify',
      'Resume',
      'Revoke',
    ])
  })

  test('pauses an active share', async () => {
    const { ctx, toasts } = fakeContext([
      'Your shares',
      'Work Claude → Bob',
      'Pause',
    ])
    const { fetchImpl, requests } = server({
      reply: () => Response.json({ ...SHARE, status: 'paused' }),
    })

    await runCommand(ctx, ENV, fetchImpl, lend)

    expect(posts(requests).map((request) => request.url)).toEqual([
      'https://splitwise.test/api/shares/s-1/pause',
    ])
    expect(toasts[0]?.message).toBe('Work Claude → Bob is now paused.')
  })

  test('revokes only after confirmation', async () => {
    const cancelled = fakeContext([
      'Your shares',
      'Work Claude → Bob',
      'Revoke',
      false,
    ])
    const first = server()
    await runCommand(cancelled.ctx, ENV, first.fetchImpl, lend)
    expect(posts(first.requests)).toHaveLength(0)
    expect(cancelled.shown.at(-1)).toMatchObject({
      kind: 'confirm',
      title: 'Revoke share?',
      danger: true,
    })

    const confirmed = fakeContext([
      'Your shares',
      'Work Claude → Bob',
      'Revoke',
      true,
    ])
    const second = server({
      reply: () => Response.json({ ...SHARE, status: 'revoked' }),
    })
    await runCommand(confirmed.ctx, ENV, second.fetchImpl, lend)
    expect(posts(second.requests).map((request) => request.url)).toEqual([
      'https://splitwise.test/api/shares/s-1/revoke',
    ])
    expect(confirmed.toasts[0]?.variant).toBe('success')
  })

  test("a 409 shows the server's reason", async () => {
    const { ctx, toasts } = fakeContext([
      'Your shares',
      'Work Claude → Bob',
      'Pause',
    ])
    const { fetchImpl } = server({
      reply: () =>
        Response.json(
          {
            error: {
              code: 'conflict',
              message: 'This share is already paused.',
            },
          },
          { status: 409 }
        ),
    })

    await runCommand(ctx, ENV, fetchImpl, lend)

    expect(toasts.map((toast) => toast.variant)).toEqual(['error'])
    expect(toasts[0]?.message).toBe('This share is already paused.')
  })
})

describe('lend: modify a share', () => {
  const ENDS_AT = '2099-01-31T00:00:00Z'
  const CAPPED = {
    ...SHARE,
    status: 'exhausted',
    terms: {
      ends_at: ENDS_AT,
      models: ['claude-a'],
      usd_limit: { amount: '5', currency: 'USD' },
      request_limit: 50,
    },
  }
  const MODIFY = ['Your shares', 'Work Claude → Bob', 'Modify']

  function patches(requests: Request[]): Request[] {
    return requests.filter((request) => request.method === 'PATCH')
  }

  function modify(
    answers: (string | boolean | undefined)[],
    reply: (request: Request) => Response = () =>
      Response.json({ ...CAPPED, status: 'active' })
  ) {
    const context = fakeContext([...MODIFY, ...answers])
    const fake = server({ shares: [CAPPED], reply })
    return {
      ...context,
      ...fake,
      run: () => runCommand(context.ctx, ENV, fake.fetchImpl, lend),
    }
  }

  test.each([
    ['scheduled', ['Modify', 'Revoke']],
    ['active', ['Modify', 'Pause', 'Revoke']],
    ['paused', ['Modify', 'Resume', 'Revoke']],
    ['exhausted', ['Modify', 'Revoke']],
  ])('offers Modify on a %s share', async (status, actions) => {
    const { ctx, shown } = fakeContext([
      'Your shares',
      'Work Claude → Bob',
      undefined,
    ])
    const { fetchImpl } = server({ shares: [{ ...SHARE, status }] })

    await runCommand(ctx, ENV, fetchImpl, lend)

    expect(shown[2]?.options?.map((option) => option.title)).toEqual(actions)
  })

  test("prefills the prompts with the share's current terms", async () => {
    const { shown, run } = modify([undefined])
    await run()
    const { shown: later, run: runLater } = modify(['Claude A', undefined])
    await runLater()
    const { shown: last, run: runLast } = modify([
      'Claude A',
      'Keep current end',
      undefined,
    ])
    await runLast()

    expect(shown[3]?.current).toEqual(['claude-a'])
    expect(later[4]).toMatchObject({ title: 'For how long?', current: ENDS_AT })
    expect(later[4]?.options?.[0]).toMatchObject({
      title: 'Keep current end',
      description: 'until 2099-01-31 00:00 UTC',
    })
    expect(last[5]).toMatchObject({ kind: 'prompt', value: '$5.00' })
  })

  test.each(['not a date', HOSTILE, null])(
    'offers to keep a current end of %p without showing a wrong date',
    async (ends_at) => {
      const context = fakeContext([...MODIFY, 'Claude A', undefined])
      const fake = server({
        shares: [{ ...CAPPED, terms: { ...CAPPED.terms, ends_at } }],
      })

      await runCommand(context.ctx, ENV, fake.fetchImpl, lend)

      expect(context.shown[4]?.options?.[0]).toEqual({
        title: 'Keep current end',
        value: ends_at,
      })
    }
  )

  test('raises the limit with a PATCH carrying only the changed field', async () => {
    const { requests, toasts, shown, run } = modify(
      ['Claude A', 'Keep current end', '$20', true],
      () =>
        Response.json({
          ...CAPPED,
          status: 'active',
          terms: {
            ...CAPPED.terms,
            usd_limit: { amount: '20', currency: 'USD' },
          },
        })
    )

    await run()

    const [patch] = patches(requests)
    expect(patch?.url).toBe('https://splitwise.test/api/shares/s-1')
    expect(await patch?.json()).toEqual({
      usd_limit: { amount: '20', currency: 'USD' },
    })
    expect(posts(requests)).toHaveLength(0)
    expect(shown.at(-1)).toMatchObject({
      kind: 'confirm',
      title: 'Modify share?',
      message:
        'Work Claude → Bob: claude-a · up to $20.00 · until 2099-01-31 00:00 UTC. Tighter limits apply to new requests immediately.',
    })
    expect(toasts).toEqual([
      {
        title: 'Share updated',
        message:
          'Work Claude → Bob is now active: claude-a · up to $20.00 · until 2099-01-31 00:00 UTC.',
        variant: 'success',
      },
    ])
  })

  test('a blank limit clears the cap with null', async () => {
    const { requests, run } = modify(['Claude A', 'Keep current end', '', true])
    await run()
    expect(await patches(requests)[0]?.json()).toEqual({ usd_limit: null })
  })

  test('sends new models and a new end, and leaves the limit alone', async () => {
    const { requests, run } = modify(['All models', '7 days', '$5.00', true])

    await run()

    const body = await patches(requests)[0]?.json()
    expect(Object.keys(body).sort()).toEqual(['ends_at', 'models'])
    expect(body.models).toEqual(['claude-a', 'claude-b'])
    expect(Date.parse(body.ends_at) - Date.now()).toBeGreaterThan(
      6.9 * 86_400_000
    )
  })

  test('sends nothing when nothing changed', async () => {
    const { requests, toasts, run } = modify([
      'Claude A',
      'Keep current end',
      '$5.00',
    ])
    await run()
    expect(patches(requests)).toHaveLength(0)
    expect(toasts).toEqual([
      {
        title: 'Nothing changed',
        message: 'Work Claude → Bob keeps its terms.',
        variant: 'info',
      },
    ])
  })

  test.each([
    [[undefined]],
    [['Claude A', undefined]],
    [['Claude A', 'Keep current end', undefined]],
    [['Claude A', 'Keep current end', '$20', false]],
  ])('sends nothing when cancelled at any step (%#)', async (answers) => {
    const { requests, toasts, run } = modify(answers)
    await run()
    expect(patches(requests)).toHaveLength(0)
    expect(posts(requests)).toHaveLength(0)
    expect(toasts).toEqual([])
  })

  test.each([
    [
      400,
      'validation_failed',
      { ends_at: 'must be after starts_at' },
      'The server rejected the request: ends_at must be after starts_at',
    ],
    [409, 'conflict', {}, 'This share was revoked.'],
    [
      404,
      'not_found',
      {},
      'That item does not exist or is not visible to you.',
    ],
  ])(
    'a %i says why the change failed',
    async (status, code, fields, message) => {
      const { toasts, run } = modify(['Claude A', '1 day', '$20', true], () =>
        Response.json(
          {
            error: {
              code,
              message: code === 'conflict' ? 'This share was revoked.' : 'x',
              ...(Object.keys(fields).length > 0 && { fields }),
            },
          },
          { status }
        )
      )
      await run()
      expect(toasts).toEqual([
        { title: 'Token Splitwise', message, variant: 'error' },
      ])
    }
  )
})

describe('lend: requests for access', () => {
  test('lists pending incoming requests and accepts one', async () => {
    const { ctx, shown, toasts } = fakeContext([
      'Requests for access',
      'Work Claude · asked by Bob',
      'Accept',
    ])
    const { fetchImpl, requests } = server({
      reply: () =>
        Response.json({ ...REQUEST, status: 'accepted', share_id: 's-9' }),
    })

    await runCommand(ctx, ENV, fetchImpl, lend)

    const list = requests.find((request) =>
      request.url.includes('/share-requests?')
    )
    expect(new URL(list?.url ?? '').searchParams.get('direction')).toBe(
      'incoming'
    )
    expect(new URL(list?.url ?? '').searchParams.get('status')).toBe('pending')
    expect(shown[1]?.options?.[0]?.description).toContain('“for the hackathon”')
    expect(shown[2]?.title).toBe('Work Claude · asked by Bob')
    expect(posts(requests).map((request) => request.url)).toEqual([
      'https://splitwise.test/api/share-requests/r-1/accept',
    ])
    expect(toasts[0]).toEqual({
      title: 'Request accepted',
      message: 'Bob can now use Work Claude.',
      variant: 'success',
    })
    expect(shown.map((dialog) => dialog.kind)).not.toContain('confirm')
  })

  test('names the provider of a request from a later page of providers', async () => {
    const { ctx, shown } = fakeContext(['Requests for access', undefined])
    const { fetchImpl } = server({
      providers: [
        { ...PROVIDER, id: 'p-0', display_name: 'Home GPT' },
        PROVIDER,
      ],
      paged: true,
    })

    await runCommand(ctx, ENV, fetchImpl, lend)

    expect(shown[0]?.options?.[0]?.description).toBe('2 providers')
    expect(shown[1]?.options?.map((option) => option.title)).toEqual([
      'Work Claude · asked by Bob',
    ])
  })

  test('opens wide enough to keep a short request message whole', async () => {
    const provider = {
      ...PROVIDER,
      id: 'p-2',
      display_name:
        "Bob's Second Provider For Requests From Friends And Groups",
    }
    const terms = {
      ends_at: '2026-12-13T20:59:00Z',
      models: ['bob-second-model-long-identifier-one'],
    }
    const { ctx, shown } = fakeContext(['Requests for access', undefined])
    const { fetchImpl } = server({
      providers: [provider],
      requests: [
        {
          ...REQUEST,
          provider_id: 'p-2',
          requester: {
            id: 'u-a',
            handle: 'lender',
            display_name: 'Alexandra Northwood-Lindqvist',
          },
          terms,
          message: 'Quick personal experiment',
        },
        {
          ...GROUP_REQUEST,
          id: 'r-2',
          provider_id: 'p-2',
          requester: {
            id: 'u-c',
            handle: 'carol',
            display_name: 'Carolina Featherstonehaugh-Smythe',
          },
          terms,
          message:
            'Could the whole cooperative borrow this for the benchmark sprint next month please',
        },
      ],
    })

    await runCommand(ctx, ENV, fetchImpl, lend)

    expect(shown[1]?.options?.map((option) => option.description)).toEqual([
      '“Quick personal experiment”',
      '“Could the whole cooperative borrow this for…',
    ])
  })

  test('keeps the provider and group in view when the requester has the longest name', async () => {
    const requester = { ...USER, display_name: LONGEST_NAME }
    const { ctx, shown } = fakeContext(['Requests for access', undefined])
    const { fetchImpl } = server({
      requests: [
        { ...REQUEST, requester },
        { ...GROUP_REQUEST, id: 'r-2', requester },
      ],
    })

    await runCommand(ctx, ENV, fetchImpl, lend)

    const [single, group] = shown[1]?.options?.map((o) => o.title) ?? []
    expect([single, group]).toEqual([
      `Work Claude · asked by ${LONGEST_NAME}`,
      `Work Claude for group Hackers · asked by ${LONGEST_NAME}`,
    ])
    expect(columnsThrough(single ?? '', 'Work Claude')).toBeLessThanOrEqual(60)
    expect(
      columnsThrough(group ?? '', 'Work Claude for group Hackers')
    ).toBeLessThanOrEqual(60)
  })

  test('shortens a long provider name in the list so the requester stays in view', async () => {
    const provider = {
      ...PROVIDER,
      display_name:
        "Bob's Second Provider For Requests From Friends And Groups",
    }
    const requester = { ...USER, display_name: LONGEST_NAME }
    const row = `Bob's Second Provider… · asked by ${LONGEST_NAME}`
    const { ctx, shown } = fakeContext(['Requests for access', row, undefined])
    const { fetchImpl } = server({
      providers: [provider],
      requests: [
        { ...REQUEST, requester },
        { ...GROUP_REQUEST, id: 'r-2', requester },
      ],
    })

    await runCommand(ctx, ENV, fetchImpl, lend)

    const titles = shown[1]?.options?.map((o) => o.title) ?? []
    expect(titles).toEqual([
      row,
      `Bob's Second Provider… for group Hackers · asked by ${LONGEST_NAME}`,
    ])
    for (const title of titles) {
      expect(columnsThrough(title, 'asked by')).toBeLessThanOrEqual(60)
    }
    expect(shown[2]?.title).toBe(
      `${provider.display_name} · asked by ${LONGEST_NAME}`
    )
  })

  test.each([
    ['Work Claude', 'Hackers', 'Work Claude for group Hackers'],
    [
      'Work Claude',
      'Northern Hemisphere Distributed Inference Research Cooperative',
      'Work Claude for group Northern Hemisphere…',
    ],
    [
      "Bob's Second Provider For Requests From Friends And Groups",
      'Northern Hemisphere Distributed Inference Research Cooperative',
      "Bob's Second Provider… for group Northern…",
    ],
    [
      'P'.repeat(64),
      'G'.repeat(64),
      `${'P'.repeat(23)}… for group ${'G'.repeat(13)}…`,
    ],
    [
      '東'.repeat(64),
      '京'.repeat(64),
      `${'東'.repeat(11)}… for group ${'京'.repeat(7)}…`,
    ],
  ])(
    'lists provider %p for group %p in a request row as %p',
    async (name, group, shortened) => {
      const requester = { ...USER, display_name: LONGEST_NAME }
      const { ctx, shown } = fakeContext(['Requests for access', undefined])
      const { fetchImpl } = server({
        providers: [{ ...PROVIDER, display_name: name }],
        requests: [
          { ...REQUEST, requester, group: { id: 'g-1', name: group } },
        ],
      })

      await runCommand(ctx, ENV, fetchImpl, lend)

      const title = shown[1]?.options?.[0]?.title ?? ''
      expect(title).toBe(`${shortened} · asked by ${LONGEST_NAME}`)
      expect(columnsThrough(title, 'asked by')).toBeLessThanOrEqual(60)
    }
  )

  test('answers a request under the full provider and group names', async () => {
    const provider =
      "Bob's Second Provider For Requests From Friends And Groups"
    const group =
      'Northern Hemisphere Distributed Inference Research Cooperative'
    const requester = { ...USER, display_name: LONGEST_NAME }
    const row = `Bob's Second Provider… for group Northern… · asked by ${LONGEST_NAME}`
    const { ctx, shown } = fakeContext(['Requests for access', row, undefined])
    const { fetchImpl } = server({
      providers: [{ ...PROVIDER, display_name: provider }],
      requests: [{ ...REQUEST, requester, group: { id: 'g-1', name: group } }],
    })

    await runCommand(ctx, ENV, fetchImpl, lend)

    expect(shown[2]?.title).toBe(
      `${provider} for group ${group} · asked by ${LONGEST_NAME}`
    )
  })

  test.each([
    ['Work Claude', 'Work Claude'],
    ['Exactly Twenty-Four Cols', 'Exactly Twenty-Four Cols'],
    ['Supercalifragilisticexpialidocious Provider', 'Supercalifragilisticexp…'],
    ['東京チームの共有プロバイダー', '東京チームの共有プロバ…'],
  ])('lists provider %p in a request row as %p', async (name, shortened) => {
    const { ctx, shown } = fakeContext(['Requests for access', undefined])
    const { fetchImpl } = server({
      providers: [{ ...PROVIDER, display_name: name }],
    })

    await runCommand(ctx, ENV, fetchImpl, lend)

    expect(shown[1]?.options?.[0]?.title).toBe(`${shortened} · asked by Bob`)
  })

  test('a request that can no longer be accepted says why', async () => {
    const { ctx, toasts } = fakeContext([
      'Requests for access',
      'Work Claude · asked by Bob',
      'Accept',
    ])
    const { fetchImpl } = server({
      reply: () =>
        Response.json(
          {
            error: {
              code: 'conflict',
              message: 'This request was withdrawn or already answered.',
            },
          },
          { status: 409 }
        ),
    })

    await runCommand(ctx, ENV, fetchImpl, lend)

    expect(toasts.map((toast) => toast.variant)).toEqual(['error'])
    expect(toasts[0]?.message).toBe(
      'This request was withdrawn or already answered.'
    )
  })

  test('accepts a group request only after confirming the whole group gets it', async () => {
    const { ctx, shown, toasts } = fakeContext([
      'Requests for access',
      'Work Claude for group Hackers · asked by Bob',
      'Accept',
      true,
    ])
    const { fetchImpl, requests } = server({
      requests: [GROUP_REQUEST],
      reply: () => Response.json({ ...GROUP_REQUEST, status: 'accepted' }),
    })

    await runCommand(ctx, ENV, fetchImpl, lend)

    const confirm = shown.at(-1)
    expect(confirm?.kind).toBe('confirm')
    expect(confirm?.message).toContain(
      'shares Work Claude with the whole group “Hackers”'
    )
    expect(posts(requests).map((request) => request.url)).toEqual([
      'https://splitwise.test/api/share-requests/r-1/accept',
    ])
    expect(toasts[0]).toEqual({
      title: 'Request accepted',
      message: 'Group Hackers can now use Work Claude.',
      variant: 'success',
    })
  })

  test('sends nothing when the group confirmation is cancelled', async () => {
    const { ctx, toasts } = fakeContext([
      'Requests for access',
      'Work Claude for group Hackers · asked by Bob',
      'Accept',
      false,
    ])
    const { fetchImpl, requests } = server({ requests: [GROUP_REQUEST] })

    await runCommand(ctx, ENV, fetchImpl, lend)

    expect(posts(requests)).toHaveLength(0)
    expect(toasts).toEqual([])
  })

  test('shows a group name from another user as plain text', async () => {
    const hostile = { id: 'g-1', name: `${ESC}[31mHack${RLO}ers` }
    const { ctx, shown } = fakeContext([
      'Requests for access',
      'Work Claude for group [31mHackers · asked by Bob',
      'Accept',
      false,
    ])
    const { fetchImpl } = server({
      requests: [{ ...GROUP_REQUEST, group: hostile }],
    })

    await runCommand(ctx, ENV, fetchImpl, lend)

    const texts = [shown[1]?.options?.[0]?.title, shown.at(-1)?.message]
    for (const text of texts) {
      expect(text).toContain('Hackers')
      expect(text).not.toContain(ESC)
      expect(text).not.toContain(RLO)
    }
  })

  test('declines a request after a danger confirm', async () => {
    const { ctx, shown, toasts } = fakeContext([
      'Requests for access',
      'Work Claude · asked by Bob',
      'Decline',
      true,
    ])
    const { fetchImpl, requests } = server({
      reply: () => Response.json({ ...REQUEST, status: 'declined' }),
    })

    await runCommand(ctx, ENV, fetchImpl, lend)

    expect(shown.at(-1)).toEqual({
      kind: 'confirm',
      title: "Decline Bob's request?",
      message:
        'Bob is notified and gets no share of Work Claude. They can ask again.',
      danger: true,
    })
    expect(posts(requests).map((request) => request.url)).toEqual([
      'https://splitwise.test/api/share-requests/r-1/decline',
    ])
    expect(toasts.map((toast) => toast.title)).toEqual(['Request declined'])
  })

  test('the Decline confirm of a group request names the group', async () => {
    const { ctx, shown } = fakeContext([
      'Requests for access',
      'Work Claude for group Hackers · asked by Bob',
      'Decline',
      false,
    ])
    const { fetchImpl } = server({ requests: [GROUP_REQUEST] })

    await runCommand(ctx, ENV, fetchImpl, lend)

    expect(shown.at(-1)?.message).toBe(
      'Bob is notified and gets no share of Work Claude for group Hackers. They can ask again.'
    )
  })

  test.each([false, undefined])(
    'a Decline not confirmed (%p) sends nothing',
    async (confirmed) => {
      const { ctx, toasts } = fakeContext([
        'Requests for access',
        'Work Claude · asked by Bob',
        'Decline',
        confirmed,
      ])
      const { fetchImpl, requests } = server()

      await runCommand(ctx, ENV, fetchImpl, lend)

      expect(posts(requests)).toHaveLength(0)
      expect(toasts).toEqual([])
    }
  )

  test('counters with new terms as the request body', async () => {
    const { ctx, toasts } = fakeContext([
      'Requests for access',
      'Work Claude · asked by Bob',
      'Propose different terms',
      'claude-b',
      '1 day',
      '2',
    ])
    const { fetchImpl, requests } = server({
      reply: () => Response.json({ ...REQUEST, status: 'countered' }),
    })

    await runCommand(ctx, ENV, fetchImpl, lend)

    const [counter] = posts(requests)
    expect(counter?.url).toBe(
      'https://splitwise.test/api/share-requests/r-1/counter'
    )
    expect(await counter?.json()).toMatchObject({
      models: ['claude-b'],
      usd_limit: { amount: '2', currency: 'USD' },
    })
    expect(toasts[0]?.title).toBe('Terms sent')
  })

  test('keeps what a counter means when the requester has the longest name', async () => {
    const requester = { ...USER, display_name: LONGEST_NAME }
    const { ctx, shown } = fakeContext([
      'Requests for access',
      `Work Claude · asked by ${LONGEST_NAME}`,
      undefined,
    ])
    const { fetchImpl } = server({ requests: [{ ...REQUEST, requester }] })

    await runCommand(ctx, ENV, fetchImpl, lend)

    expect(shown.at(-1)?.options?.[1]?.description).toBe(
      'they must accept them'
    )
  })

  test('shows names from other users as plain, bounded text', async () => {
    const hostile = {
      ...USER,
      display_name: `${ESC}[31mEve${RLO}${'x'.repeat(500)}`,
    }
    const { ctx, shown } = fakeContext(['Requests for access', undefined])
    const { fetchImpl } = server({
      requests: [{ ...REQUEST, requester: hostile }],
    })

    await runCommand(ctx, ENV, fetchImpl, lend)

    const title = shown[1]?.options?.[0]?.title ?? ''
    expect(title).not.toContain(ESC)
    expect(title).not.toContain(RLO)
    expect(title.length).toBeLessThan(260)
  })
})
