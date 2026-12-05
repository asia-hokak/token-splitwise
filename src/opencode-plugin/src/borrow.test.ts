import type { components } from '@token-splitwise/sdk'
import { describe, expect, test } from 'bun:test'
import { askTerms, borrow, toOption } from './borrow'
import { PAGE_LIMIT } from './format'
import {
  ENV,
  HOSTILE,
  NOT_NUMBERS,
  expectNeutralised,
  fakeContext,
  onePerPage,
  posts,
  stubFetch,
} from './test-support'
import { runCommand } from './tui'

type Borrowable = components['schemas']['Borrowable']
type Share = components['schemas']['Share']
type ShareRequest = components['schemas']['ShareRequest']
type ShareTerms = components['schemas']['ShareTerms']

const NOW = Date.parse('2026-12-04T10:00:00Z')
const DAY_MS = 86_400_000
const ADVANCED = 'Advanced: start time, request limit, output cap'
const USE = 'How to use it'
const ASK_AGAIN = 'Ask for different terms'

function utcMinute(ms: number): string {
  return new Date(ms).toISOString().slice(0, 16).replace('T', ' ')
}

const bob = { id: 'u_bob', handle: 'bob', display_name: 'Bob' }
const models = [
  { id: 'claude-sonnet-4-5', display_name: 'Claude Sonnet 4.5' },
  { id: 'claude-haiku-4-5', display_name: 'Claude Haiku 4.5' },
]

function share(overrides: Partial<Share> = {}): Share {
  return {
    id: 'sh_1',
    provider: {
      id: 'prov_1',
      kind: 'anthropic',
      display_name: 'Bob Anthropic',
    },
    lender: bob,
    grantee: { type: 'user', id: 'u_alice' },
    status: 'active',
    approval_mode: 'auto',
    terms: {
      ends_at: '2026-12-31T00:00:00Z',
      models: ['claude-sonnet-4-5'],
      usd_limit: { amount: '10', currency: 'USD' },
    },
    spent: { amount: '5.75', currency: 'USD' },
    requests_used: 3,
    created_at: '2026-12-01T00:00:00Z',
    ...overrides,
  }
}

function item(overrides: Partial<Borrowable> = {}): Borrowable {
  return {
    provider: {
      id: 'prov_1',
      kind: 'anthropic',
      display_name: 'Bob Anthropic',
      models,
    },
    owner: bob,
    via: { type: 'user', id: 'u_bob' },
    usable: false,
    ...overrides,
  }
}

const usable = item({
  usable: true,
  share: share(),
  remaining: { amount: '4.25', currency: 'USD' },
})
const pending = item({
  provider: {
    id: 'prov_2',
    kind: 'openai',
    display_name: 'Team OpenAI',
    models: [{ id: 'gpt-5' }],
  },
  via: { type: 'group', id: 'g_1', display_name: 'Alpha team' },
  pending_request_id: 'req_1',
})
const scheduled = item({
  share: share({
    status: 'scheduled',
    approval_mode: 'auto',
    terms: { ...share().terms, starts_at: '2026-12-20T09:30:00Z' },
  }),
  remaining: { amount: '10', currency: 'USD' },
})

function outgoing(
  group?: ShareRequest['group'],
  status: ShareRequest['status'] = 'pending'
): ShareRequest {
  return {
    id: 'req_1',
    provider_id: 'prov_2',
    requester: { id: 'u_alice', handle: 'alice', display_name: 'Alice' },
    owner: bob,
    status,
    terms: { ends_at: '2026-12-31T00:00:00Z', models: ['gpt-5'] },
    created_at: '2026-12-01T00:00:00Z',
    ...(group && { group }),
  }
}

function server(
  items: Borrowable[],
  onPost: (request: Request) => Response = () =>
    Response.json({}, { status: 201 }),
  onOutgoing: (request: Request) => Response = () =>
    Response.json({ items: [], next_cursor: null })
) {
  return stubFetch((request) => {
    const { pathname } = new URL(request.url)
    if (request.method === 'GET' && pathname === '/api/borrow')
      return Response.json({ items, next_cursor: null })
    if (request.method === 'GET' && pathname === '/api/share-requests')
      return onOutgoing(request)
    if (request.method === 'POST' && pathname === '/api/share-requests')
      return onPost(request)
    return Response.json(
      { error: { code: 'not_found', message: 'not found' } },
      { status: 404 }
    )
  })
}

const COUNTER_TERMS: ShareTerms = {
  ends_at: '2026-12-31T00:00:00Z',
  models: ['gpt-5'],
  usd_limit: { amount: '3', currency: 'USD' },
}

function counterServer(
  request: Partial<ShareRequest> = {},
  shareStatus: Share['status'] | null = 'active',
  onDecide?: (request: Request) => Response
) {
  const countered = {
    ...outgoing(undefined, 'countered'),
    counter_terms: COUNTER_TERMS,
    ...request,
  }
  const accepted = share({
    id: 'sh_9',
    provider: { id: 'prov_2', kind: 'openai', display_name: 'Team OpenAI' },
    status: shareStatus ?? 'active',
    terms: countered.counter_terms,
    spent: { amount: '0', currency: 'USD' },
    requests_used: 0,
  })
  return stubFetch((request) => {
    const { pathname, searchParams } = new URL(request.url)
    if (pathname === '/api/borrow')
      return Response.json({ items: [pending], next_cursor: null })
    if (pathname === '/api/share-requests')
      return Response.json({
        items: searchParams.get('status') === 'countered' ? [countered] : [],
        next_cursor: null,
      })
    if (pathname === '/api/shares/sh_9' && shareStatus !== null)
      return Response.json(accepted)
    if (request.method === 'POST')
      return (
        onDecide?.(request) ??
        Response.json({ ...countered, status: 'accepted', share_id: 'sh_9' })
      )
    return Response.json(
      { error: { code: 'not_found', message: 'not found' } },
      { status: 404 }
    )
  })
}

describe('/borrow', () => {
  test('lists shared providers grouped by friend or group, with limits and access state', async () => {
    const { ctx, shown } = fakeContext([undefined])
    const { fetchImpl, requests } = server([usable, pending])

    await runCommand(ctx, ENV, fetchImpl, borrow)

    expect(
      requests.map((request) => {
        const url = new URL(request.url)
        return `${url.pathname}${url.search}`
      })
    ).toEqual([
      `/api/borrow?limit=${PAGE_LIMIT}`,
      `/api/share-requests?direction=outgoing&status=pending&limit=${PAGE_LIMIT}`,
      `/api/share-requests?direction=outgoing&status=countered&limit=${PAGE_LIMIT}`,
    ])
    expect(shown[0]?.title).toBe('Shared with you')
    expect(
      shown[0]?.options?.map(({ title, description, footer, category }) => ({
        title,
        description,
        footer,
        category,
      }))
    ).toEqual([
      {
        title: 'Bob Anthropic',
        description: 'from Bob · $4.25 left · until 2026-12-31 00:00 UTC',
        footer: 'ready, Ask',
        category: 'Friends',
      },
      {
        title: 'Team OpenAI',
        description: 'from Bob · gpt-5',
        footer: 'requested',
        category: 'Group: Alpha team',
      },
    ])
  })

  describe('twin shares of one provider', () => {
    const twin = item({
      usable: true,
      share: share({
        id: 'sh_2',
        terms: {
          ends_at: '2027-01-07T12:30:00Z',
          models: ['claude-sonnet-4-5'],
          usd_limit: { amount: '50', currency: 'USD' },
        },
        spent: { amount: '12.5', currency: 'USD' },
        requests_used: 1,
      }),
      remaining: { amount: '37.5', currency: 'USD' },
    })
    const carols = item({
      provider: {
        id: 'prov_3',
        kind: 'anthropic',
        display_name: 'Bob Anthropic',
        models,
      },
      owner: { id: 'u_carol', handle: 'carol', display_name: 'Carol' },
      via: { type: 'user', id: 'u_carol' },
      usable: true,
      share: share({
        id: 'sh_3',
        provider: {
          id: 'prov_3',
          kind: 'anthropic',
          display_name: 'Bob Anthropic',
        },
        lender: { id: 'u_carol', handle: 'carol', display_name: 'Carol' },
      }),
      remaining: { amount: '4.25', currency: 'USD' },
    })

    test("lists each of the server's items as its own row, with its own remaining and end, and reads nothing more", async () => {
      const { ctx, shown } = fakeContext([undefined])
      const { fetchImpl, requests } = server([usable, twin, pending])

      await runCommand(ctx, ENV, fetchImpl, borrow)

      expect(
        shown[0]?.options?.map(({ title, description, footer, category }) => ({
          title,
          description,
          footer,
          category,
        }))
      ).toEqual([
        {
          title: 'Bob Anthropic',
          description: 'from Bob · $4.25 left · until 2026-12-31 00:00 UTC',
          footer: 'ready, Ask',
          category: 'Friends',
        },
        {
          title: 'Bob Anthropic',
          description: 'from Bob · $37.50 left · until 2027-01-07 12:30 UTC',
          footer: 'ready, Ask',
          category: 'Friends',
        },
        {
          title: 'Team OpenAI',
          description: 'from Bob · gpt-5',
          footer: 'requested',
          category: 'Group: Alpha team',
        },
      ])
      expect(requests.map((request) => new URL(request.url).pathname)).toEqual([
        '/api/borrow',
        '/api/share-requests',
        '/api/share-requests',
      ])
    })

    test("How to use it on a twin's row names that share's models, with the label that tells the twins apart", async () => {
      const { ctx, shown } = fakeContext(['Bob Anthropic', USE])
      const { fetchImpl } = server([twin, usable])

      await runCommand(ctx, ENV, fetchImpl, borrow)

      expect(shown[2]?.message?.split('\n').slice(0, 3)).toEqual([
        'Shared by Bob: $37.50 left, until 2027-01-07 12:30 UTC.',
        'Pick it from the model list:',
        "  claude-sonnet-4-5 · bob's Bob Anthropic · until 2027-01-07 12:30 UTC",
      ])
    })

    test('a single share keeps its model name', async () => {
      const { ctx, shown } = fakeContext(['Bob Anthropic', USE])
      const { fetchImpl } = server([usable])

      await runCommand(ctx, ENV, fetchImpl, borrow)

      expect(shown[2]?.message?.split('\n')[2]).toBe(
        "  claude-sonnet-4-5 · bob's Bob Anthropic"
      )
    })

    test('a model only one of the twins shares gets no label', async () => {
      const { ctx, shown } = fakeContext(['Bob Anthropic', USE])
      const { fetchImpl } = server([
        item({
          usable: true,
          share: share({
            terms: {
              ...share().terms,
              models: ['claude-sonnet-4-5', 'claude-haiku-4-5'],
            },
          }),
        }),
        twin,
      ])

      await runCommand(ctx, ENV, fetchImpl, borrow)

      expect(shown[2]?.message?.split('\n').slice(2, 4)).toEqual([
        "  claude-sonnet-4-5 · bob's Bob Anthropic · until 2026-12-31 00:00 UTC",
        "  claude-haiku-4-5 · bob's Bob Anthropic",
      ])
    })

    test('shares of the same provider name from different lenders get no label', async () => {
      const { ctx, shown } = fakeContext(['Bob Anthropic', USE])
      const { fetchImpl } = server([usable, carols])

      await runCommand(ctx, ENV, fetchImpl, borrow)

      expect(shown[0]?.options).toHaveLength(2)
      expect(shown[2]?.message?.split('\n')[2]).toBe(
        "  claude-sonnet-4-5 · bob's Bob Anthropic"
      )
    })

    test("accepting different terms beside a usable share names the new share's models with their label", async () => {
      const { ctx, shown } = fakeContext([
        'Bob Anthropic',
        ASK_AGAIN,
        'Accept',
        true,
      ])
      const terms: ShareTerms = {
        ends_at: '2027-02-01T00:00:00Z',
        models: ['claude-sonnet-4-5'],
        usd_limit: { amount: '3', currency: 'USD' },
      }
      const countered = {
        ...outgoing(undefined, 'countered'),
        provider_id: 'prov_1',
        counter_terms: terms,
      }
      const accepted = share({
        id: 'sh_9',
        terms,
        spent: { amount: '0', currency: 'USD' },
        requests_used: 0,
      })
      const { fetchImpl } = stubFetch((request) => {
        const { pathname, searchParams } = new URL(request.url)
        if (pathname === '/api/borrow')
          return Response.json({
            items: [{ ...usable, pending_request_id: 'req_1' }],
            next_cursor: null,
          })
        if (pathname === '/api/share-requests')
          return Response.json({
            items:
              searchParams.get('status') === 'countered' ? [countered] : [],
            next_cursor: null,
          })
        if (pathname === '/api/shares/sh_9') return Response.json(accepted)
        return Response.json({
          ...countered,
          status: 'accepted',
          share_id: 'sh_9',
        })
      })

      await runCommand(ctx, ENV, fetchImpl, borrow)

      expect(shown.at(-1)?.message?.split('\n')[2]).toBe(
        "  claude-sonnet-4-5 · bob's Bob Anthropic · until 2027-02-01 00:00 UTC"
      )
    })
  })

  test('drops whole model details, not the expiry, from a row too long for the dialog', async () => {
    const { ctx, shown } = fakeContext([undefined])
    const { fetchImpl } = server([
      {
        ...usable,
        provider: {
          ...usable.provider,
          models: [
            { id: 'ts-newuser-title-with-a-much-longer-model-name' },
            { id: 'another-model-with-a-long-name' },
          ],
        },
      },
    ])

    await runCommand(ctx, ENV, fetchImpl, borrow)

    const [option] = shown[0]?.options ?? []
    expect(option?.description).toBe(
      'from Bob · $4.25 left · until 2026-12-31 00:00 UTC'
    )
    expect(option?.footer).toBe('ready, Ask')
  })

  test('How to use it names the model to pick for a usable share as /models shows it, without asking', async () => {
    const { ctx, shown, toasts } = fakeContext(['Bob Anthropic', USE])
    const { fetchImpl, requests } = server([usable])

    await runCommand(ctx, ENV, fetchImpl, borrow)

    expect(posts(requests)).toEqual([])
    expect(toasts).toEqual([])
    expect(shown[1]).toMatchObject({ kind: 'select', title: 'Bob Anthropic' })
    expect(shown[1]?.options?.map((option) => option.title)).toEqual([
      USE,
      ASK_AGAIN,
    ])
    expect(shown[2]).toEqual({
      kind: 'alert',
      title: 'Bob Anthropic is ready to use',
      message: [
        'Shared by Bob: $4.25 left, until 2026-12-31 00:00 UTC.',
        'Pick it from the model list:',
        "  claude-sonnet-4-5 · bob's Bob Anthropic",
        'Not listed? It appears in the model list within 30 seconds.',
      ].join('\n'),
    })
  })

  test('shows a share status from the server as plain text', async () => {
    const { ctx, shown } = fakeContext([undefined])
    const status = HOSTILE as Share['status']
    const { fetchImpl } = server([item({ share: share({ status }) })])

    await runCommand(ctx, ENV, fetchImpl, borrow)

    expectNeutralised(shown[0]?.options?.[0]?.footer)
  })

  test('shows a share id from the server as plain text in How to use it', async () => {
    const { ctx, shown } = fakeContext(['Bob Anthropic', USE])
    const provider = { ...share().provider, display_name: '' }
    const { fetchImpl } = server([
      { ...usable, share: share({ id: HOSTILE, provider }) },
    ])

    await runCommand(ctx, ENV, fetchImpl, borrow)

    expectNeutralised(shown[2]?.message)
  })

  test('lists every shared model by its /models name', async () => {
    const { ctx, shown } = fakeContext(['Bob Anthropic', USE])
    const terms = {
      ...share().terms,
      models: ['claude-sonnet-4-5', 'claude-haiku-4-5'],
    }
    const { fetchImpl } = server([{ ...usable, share: share({ terms }) }])

    await runCommand(ctx, ENV, fetchImpl, borrow)

    expect(shown[2]?.message).toBe(
      [
        'Shared by Bob: $4.25 left, until 2026-12-31 00:00 UTC.',
        'Pick one of these from the model list:',
        "  claude-sonnet-4-5 · bob's Bob Anthropic",
        "  claude-haiku-4-5 · bob's Bob Anthropic",
        'Not listed? It appears in the model list within 30 seconds.',
      ].join('\n')
    )
  })

  test('shortens a long provider name in the model name as /models does', async () => {
    const long = 'P'.repeat(70)
    const { ctx, shown } = fakeContext([long, USE])
    const { fetchImpl } = server([
      {
        ...usable,
        provider: { ...usable.provider, display_name: long },
        share: share({
          provider: { id: 'prov_1', kind: 'anthropic', display_name: long },
        }),
      },
    ])

    await runCommand(ctx, ENV, fetchImpl, borrow)

    expect(shown[2]?.message?.split('\n')[2]).toBe(
      `  claude-sonnet-4-5 · bob's ${'P'.repeat(63)}…`
    )
  })

  test('cancelling the choice on a usable share shows and sends nothing more', async () => {
    const { ctx, shown, toasts } = fakeContext(['Bob Anthropic', undefined])
    const { fetchImpl, requests } = server([usable])

    await runCommand(ctx, ENV, fetchImpl, borrow)

    expect(shown).toHaveLength(2)
    expect(toasts).toEqual([])
    expect(posts(requests)).toEqual([])
  })

  test('Ask for different terms on a usable share starts from its terms and, without Advanced, asks for its limits', async () => {
    const { ctx, shown, toasts } = fakeContext([
      'Bob Anthropic',
      ASK_AGAIN,
      'Claude Sonnet 4.5',
      '7 days',
      '$10.00',
      'Send request',
      '',
      true,
    ])
    const terms = {
      ...share().terms,
      ends_at: new Date(Date.now() + 6.6 * DAY_MS).toISOString(),
      request_limit: 40,
      max_output_tokens: 512,
    }
    const { fetchImpl, requests } = server([
      { ...usable, share: share({ terms }) },
    ])

    await runCommand(ctx, ENV, fetchImpl, borrow)

    expect(
      shown
        .slice(2, 5)
        .map(({ kind, current, value }) => ({ kind, current, value }))
    ).toEqual([
      { kind: 'select', current: ['claude-sonnet-4-5'], value: undefined },
      { kind: 'select', current: 7, value: undefined },
      { kind: 'prompt', current: undefined, value: '$10.00' },
    ])
    expect((await posts(requests)[0]!.json()).terms).toEqual({
      ends_at: expect.any(String),
      models: ['claude-sonnet-4-5'],
      usd_limit: { amount: '10', currency: 'USD' },
      request_limit: 40,
      max_output_tokens: 512,
    })
    expect(toasts.map((toast) => toast.title)).toEqual(['Request sent'])
  })

  test('Advanced on a usable share starts from its request limit and output cap, not its passed start', async () => {
    const { ctx, shown } = fakeContext([
      'Bob Anthropic',
      ASK_AGAIN,
      'Claude Sonnet 4.5',
      '7 days',
      '$10.00',
      ADVANCED,
      '',
      '40',
      undefined,
    ])
    const terms = {
      ...share().terms,
      starts_at: '2026-01-01T00:00:00Z',
      request_limit: 40,
      max_output_tokens: 512,
    }
    const { fetchImpl } = server([{ ...usable, share: share({ terms }) }])

    await runCommand(ctx, ENV, fetchImpl, borrow)

    expect(
      shown.slice(6, 9).map(({ title, value }) => ({ title, value }))
    ).toEqual([
      { title: 'Start time (optional)', value: undefined },
      { title: 'Request limit (optional)', value: '40' },
      { title: 'Output cap (optional)', value: '512' },
    ])
  })

  test('Ask for different terms on a usable chatgpt_codex share neither offers nor sends an output cap', async () => {
    const { ctx, shown } = fakeContext([
      'Bob Anthropic',
      ASK_AGAIN,
      'Claude Sonnet 4.5',
      '7 days',
      '$10.00',
      'Send request',
      '',
      true,
    ])
    const terms = {
      ...share().terms,
      request_limit: 40,
      max_output_tokens: 512,
    }
    const { fetchImpl, requests } = server([
      {
        ...usable,
        provider: { ...usable.provider, kind: 'chatgpt_codex' },
        share: share({ terms }),
      },
    ])

    await runCommand(ctx, ENV, fetchImpl, borrow)

    expect(shown[5]?.options?.map((option) => option.title)).toEqual([
      'Send request',
      'Advanced: start time, request limit',
    ])
    expect((await posts(requests)[0]!.json()).terms).not.toHaveProperty(
      'max_output_tokens'
    )
  })

  test('a usable share you already asked about reads ready, requested and is not asked for again', async () => {
    const { ctx, shown, toasts } = fakeContext(['Bob Anthropic', ASK_AGAIN])
    const { fetchImpl, requests } = server([
      { ...usable, pending_request_id: 'req_1' },
    ])

    await runCommand(ctx, ENV, fetchImpl, borrow)

    expect(shown[0]?.options?.[0]?.footer).toBe('ready, requested')
    expect(posts(requests)).toEqual([])
    expect(toasts.map((toast) => toast.message)).toEqual([
      'You already asked Bob. You will be notified of their decision.',
    ])
  })

  test('a counter-offer on a usable share is answered from Ask for different terms', async () => {
    const { ctx, shown } = fakeContext(['Bob Anthropic', ASK_AGAIN, undefined])
    const countered = {
      ...outgoing(undefined, 'countered'),
      provider_id: 'prov_1',
      counter_terms: COUNTER_TERMS,
    }
    const { fetchImpl } = server(
      [{ ...usable, pending_request_id: 'req_1' }],
      undefined,
      (request) =>
        Response.json({
          items:
            new URL(request.url).searchParams.get('status') === 'countered'
              ? [countered]
              : [],
          next_cursor: null,
        })
    )

    await runCommand(ctx, ENV, fetchImpl, borrow)

    expect(shown[2]?.title).toBe('Bob proposed different terms')
  })

  test('lists a scheduled share with its start date, kept when the row is cut', async () => {
    const { ctx, shown } = fakeContext([undefined])
    const { fetchImpl } = server([scheduled])

    await runCommand(ctx, ENV, fetchImpl, borrow)

    const [option] = shown[0]?.options ?? []
    expect(option?.description).toBe(
      'from Bob · starts 2026-12-20 09:30 UTC · $10.00 left · until 2026-12-31 00:00 UTC'
    )
    expect(option?.footer).toBe('scheduled')
  })

  test('says when a scheduled auto share starts instead of offering Ask', async () => {
    const { ctx, shown, toasts } = fakeContext(['Bob Anthropic'])
    const { fetchImpl, requests } = server([scheduled])

    await runCommand(ctx, ENV, fetchImpl, borrow)

    expect(posts(requests)).toEqual([])
    expect(shown).toHaveLength(1)
    expect(toasts).toEqual([
      {
        title: 'Bob Anthropic starts 2026-12-20 09:30 UTC',
        message: 'It appears in the model list when it starts.',
        variant: 'info',
      },
    ])
  })

  test('offers Ask on a scheduled ask share, starting from its terms', async () => {
    const { ctx, shown, toasts } = fakeContext([
      'Bob Anthropic',
      'Claude Sonnet 4.5',
      '7 days',
      '$10.00',
      'Send request',
      '',
      true,
    ])
    const { fetchImpl, requests } = server([
      { ...scheduled, share: { ...scheduled.share!, approval_mode: 'ask' } },
    ])

    await runCommand(ctx, ENV, fetchImpl, borrow)

    const [option] = shown[0]?.options ?? []
    expect(option?.description).toStartWith(
      'from Bob · starts 2026-12-20 09:30 UTC ·'
    )
    expect(option?.footer).toBe('scheduled, on request')
    expect(shown[1]?.current).toEqual(['claude-sonnet-4-5'])
    expect(await posts(requests)[0]!.json()).toMatchObject({
      provider_id: 'prov_1',
      terms: {
        models: ['claude-sonnet-4-5'],
        usd_limit: { amount: '10', currency: 'USD' },
      },
    })
    expect(toasts.map((toast) => toast.title)).toEqual(['Request sent'])
  })

  test('does not ask again while a request is pending', async () => {
    const { ctx, toasts } = fakeContext(['Team OpenAI'])
    const { fetchImpl, requests } = server([pending])

    await runCommand(ctx, ENV, fetchImpl, borrow)

    expect(posts(requests)).toEqual([])
    expect(toasts.map((toast) => toast.message)).toEqual([
      'You already asked Bob. You will be notified of their decision.',
    ])
  })

  test('says which group your own pending request is for, in the list and the toast', async () => {
    const { ctx, shown, toasts } = fakeContext(['Team OpenAI'])
    const { fetchImpl } = server([pending], undefined, () =>
      Response.json({
        items: [outgoing({ id: 'g_2', name: 'Beta team' })],
        next_cursor: null,
      })
    )

    await runCommand(ctx, ENV, fetchImpl, borrow)

    expect(shown[0]?.options?.[0]?.description).toBe(
      'from Bob · gpt-5 · requested for group Beta team'
    )
    expect(toasts.map((toast) => toast.message)).toEqual([
      'You already asked Bob for group Beta team. You will be notified of their decision.',
    ])
  })

  test('shows a counter-offer with its terms and offers Accept and Decline', async () => {
    const { ctx, shown, toasts } = fakeContext(['Team OpenAI', undefined])
    const { fetchImpl, requests } = counterServer()

    await runCommand(ctx, ENV, fetchImpl, borrow)

    expect(shown[0]?.options?.[0]?.footer).toBe('requested')
    expect(shown[1]?.title).toBe('Bob proposed different terms')
    expect(
      shown[1]?.options?.map(({ title, description }) => ({
        title,
        description,
      }))
    ).toEqual([
      {
        title: 'Accept',
        description: 'gpt-5 · until 2026-12-31 00:00 UTC · up to $3.00',
      },
      { title: 'Decline', description: 'close the request' },
    ])
    expect(posts(requests)).toEqual([])
    expect(toasts).toEqual([])
  })

  test('shows every term of a counter-offer, and the group it is for', async () => {
    const { ctx, shown } = fakeContext(['Team OpenAI', 'Accept', false])
    const { fetchImpl } = counterServer({
      group: { id: 'g_2', name: 'Beta team' },
      counter_terms: {
        starts_at: '2026-12-20T09:30:00Z',
        ends_at: '2026-12-31T00:00:00Z',
        models: ['gpt-5', 'gpt-5-mini'],
        request_limit: 50,
        max_output_tokens: 1,
      },
    })

    await runCommand(ctx, ENV, fetchImpl, borrow)

    expect(shown[1]?.title).toBe(
      'Bob proposed different terms for group Beta team'
    )
    expect(shown[1]?.options?.[0]).toMatchObject({
      description: 'gpt-5, gpt-5-mini',
      footer: '+4 more terms',
    })
    expect(shown[2]).toEqual({
      kind: 'confirm',
      title: "Accept Bob's counter-offer for Team OpenAI?",
      message:
        'gpt-5, gpt-5-mini from 2026-12-20 09:30 UTC until 2026-12-31 00:00 UTC, with no USD cap, at most 50 requests, at most 1 output token per request. Access starts on these terms for the whole group Beta team: every member can use Team OpenAI. Usage you incur is billable to you.',
    })
  })

  test('shows counter-offer limits that are not numbers as ?', async () => {
    const { ctx, shown } = fakeContext(['Team OpenAI', 'Accept', false])
    const { fetchImpl } = counterServer({
      counter_terms: {
        ...COUNTER_TERMS,
        request_limit: HOSTILE as unknown as number,
        max_output_tokens: {} as number,
      },
    })

    await runCommand(ctx, ENV, fetchImpl, borrow)

    const message = shown.find((dialog) => dialog.kind === 'confirm')?.message
    expect(message).toContain(
      'at most ? requests, at most ? output tokens per request.'
    )
    expect(message).not.toContain('aGk=')
  })

  test.each(['not a date', HOSTILE, null])(
    'leaves out a counter-offer end of %p rather than show a wrong date',
    async (ends_at) => {
      const { ctx, shown } = fakeContext(['Team OpenAI', 'Accept', false])
      const { fetchImpl } = counterServer({
        counter_terms: { ...COUNTER_TERMS, ends_at: ends_at as string },
      })

      await runCommand(ctx, ENV, fetchImpl, borrow)

      expect(shown[1]?.options?.[0]?.description).toBe('gpt-5 · up to $3.00')
      expect(shown[2]?.message).toStartWith('gpt-5 up to $3.00.')
    }
  )

  test('ends a counter-offer row with how many terms did not fit', async () => {
    const rows = []
    for (const counter_terms of [
      { ...COUNTER_TERMS, request_limit: 50, max_output_tokens: 1000 },
      { ends_at: COUNTER_TERMS.ends_at, models: ['gpt-5'], request_limit: 50 },
    ]) {
      const { ctx, shown } = fakeContext(['Team OpenAI', undefined])
      const { fetchImpl } = counterServer({ counter_terms })

      await runCommand(ctx, ENV, fetchImpl, borrow)

      const { description, footer } = shown[1]?.options?.[0] ?? {}
      rows.push({ description, footer })
    }

    expect(rows).toEqual([
      {
        description: 'gpt-5 · until 2026-12-31 00:00 UTC · up to $3.00',
        footer: '+2 more terms',
      },
      {
        description: 'gpt-5 · until 2026-12-31 00:00 UTC · with no USD cap',
        footer: '+1 more term',
      },
    ])
  })

  test('Accept accepts the counter-offer and names the model to pick from the model list', async () => {
    const { ctx, shown, toasts } = fakeContext(['Team OpenAI', 'Accept', true])
    const { fetchImpl, requests } = counterServer()

    await runCommand(ctx, ENV, fetchImpl, borrow)

    expect(shown[2]).toEqual({
      kind: 'confirm',
      title: "Accept Bob's counter-offer for Team OpenAI?",
      message:
        'gpt-5 until 2026-12-31 00:00 UTC, up to $3.00. Access starts on these terms. Usage you incur is billable to you.',
    })
    expect(posts(requests).map((post) => new URL(post.url).pathname)).toEqual([
      '/api/share-requests/req_1/accept',
    ])
    expect(toasts).toEqual([
      {
        title: 'Counter-offer accepted',
        message:
          "Accepted Bob's terms for Team OpenAI. Pick it from the model list.",
        variant: 'success',
      },
    ])
    expect(shown[3]).toEqual({
      kind: 'alert',
      title: 'Team OpenAI is ready to use',
      message: [
        'Shared by Bob: $3.00 left, until 2026-12-31 00:00 UTC.',
        'Pick it from the model list:',
        "  gpt-5 · bob's Team OpenAI",
        'Not listed? It appears in the model list within 30 seconds.',
      ].join('\n'),
    })
  })

  test('Accept on a counter-offer that starts later says when it appears in the model list', async () => {
    const { ctx, shown, toasts } = fakeContext(['Team OpenAI', 'Accept', true])
    const { fetchImpl } = counterServer(
      {
        counter_terms: {
          ...COUNTER_TERMS,
          starts_at: '2026-12-20T09:30:00Z',
        },
      },
      'scheduled'
    )

    await runCommand(ctx, ENV, fetchImpl, borrow)

    expect(shown).toHaveLength(3)
    expect(toasts.map((toast) => toast.message)).toEqual([
      "Accepted Bob's terms for Team OpenAI. It starts 2026-12-20 09:30 UTC and appears in the model list then.",
    ])
  })

  test('Accept still reports success when the new share cannot be loaded', async () => {
    const { ctx, shown, toasts } = fakeContext(['Team OpenAI', 'Accept', true])
    const { fetchImpl } = counterServer({}, null)

    await runCommand(ctx, ENV, fetchImpl, borrow)

    expect(shown).toHaveLength(3)
    expect(toasts).toEqual([
      {
        title: 'Counter-offer accepted',
        message:
          "Accepted Bob's terms for Team OpenAI. Run /borrow to see when you can use it.",
        variant: 'success',
      },
    ])
  })

  test('Decline declines the counter-offer', async () => {
    const { ctx, shown, toasts } = fakeContext(['Team OpenAI', 'Decline', true])
    const { fetchImpl, requests } = counterServer()

    await runCommand(ctx, ENV, fetchImpl, borrow)

    expect(shown[2]).toEqual({
      kind: 'confirm',
      title: "Decline Bob's counter-offer for Team OpenAI?",
      message: 'The request closes. You can ask again with different terms.',
      danger: true,
    })
    expect(posts(requests).map((post) => new URL(post.url).pathname)).toEqual([
      '/api/share-requests/req_1/decline',
    ])
    expect(toasts).toEqual([
      {
        title: 'Counter-offer declined',
        message:
          "Declined Bob's terms for Team OpenAI. Run /borrow to ask again with different terms.",
        variant: 'success',
      },
    ])
  })

  test.each(['Accept', 'Decline'])(
    'cancelling the %s confirmation sends nothing',
    async (decision) => {
      const { ctx, toasts } = fakeContext(['Team OpenAI', decision, undefined])
      const { fetchImpl, requests } = counterServer()

      await runCommand(ctx, ENV, fetchImpl, borrow)

      expect(posts(requests)).toEqual([])
      expect(toasts).toEqual([])
    }
  )

  test.each([
    [
      404,
      { code: 'not_found', message: 'not found' },
      'This counter-offer no longer exists or you no longer have access. Run /borrow again.',
    ],
    [
      409,
      {
        code: 'conflict',
        message: 'This request was withdrawn or already answered.',
      },
      'This request was withdrawn or already answered.',
    ],
    [
      409,
      { code: 'conflict', message: '' },
      'That changed in the meantime. Run the command again.',
    ],
  ])('a %i on Accept shows a clear message', async (status, error, message) => {
    const { ctx, toasts } = fakeContext(['Team OpenAI', 'Accept', true])
    const { fetchImpl } = counterServer({}, 'active', () =>
      Response.json({ error }, { status })
    )

    await runCommand(ctx, ENV, fetchImpl, borrow)

    expect(toasts).toEqual([
      { title: 'Token Splitwise', message, variant: 'error' },
    ])
  })

  test('a 404 on Decline shows the same message', async () => {
    const { ctx, toasts } = fakeContext(['Team OpenAI', 'Decline', true])
    const { fetchImpl } = counterServer({}, 'active', () =>
      Response.json(
        { error: { code: 'not_found', message: 'not found' } },
        { status: 404 }
      )
    )

    await runCommand(ctx, ENV, fetchImpl, borrow)

    expect(toasts.map((toast) => toast.message)).toEqual([
      'This counter-offer no longer exists or you no longer have access. Run /borrow again.',
    ])
  })

  test('finds your request for an item on a later page of your requests', async () => {
    const { ctx, toasts } = fakeContext(['Team OpenAI'])
    const { fetchImpl } = server([pending], undefined, (request) =>
      onePerPage(request, [
        { ...outgoing(), id: 'req_0' },
        outgoing({ id: 'g_1', name: 'Alpha team' }),
      ])
    )

    await runCommand(ctx, ENV, fetchImpl, borrow)

    expect(toasts.map((toast) => toast.message)).toEqual([
      'You already asked Bob for group Alpha team. You will be notified of their decision.',
    ])
  })

  test('a request without a group reads as before', async () => {
    const { ctx, shown, toasts } = fakeContext(['Team OpenAI'])
    const { fetchImpl } = server([pending], undefined, () =>
      Response.json({ items: [outgoing()], next_cursor: null })
    )

    await runCommand(ctx, ENV, fetchImpl, borrow)

    expect(shown[0]?.options?.[0]?.description).toBe('from Bob · gpt-5')
    expect(toasts.map((toast) => toast.message)).toEqual([
      'You already asked Bob. You will be notified of their decision.',
    ])
  })

  test('strips terminal escapes and bidi overrides from the group name', async () => {
    const { ctx, shown, toasts } = fakeContext(['Team OpenAI'])
    const { fetchImpl } = server([pending], undefined, () =>
      Response.json({
        items: [outgoing({ id: 'g_2', name: '\u202eEvil\u001b[2J\nteam' })],
        next_cursor: null,
      })
    )

    await runCommand(ctx, ENV, fetchImpl, borrow)

    expect(shown[0]?.options?.[0]?.description).toBe(
      'from Bob · gpt-5 · requested for group Evil [2J team'
    )
    expect(toasts[0]?.message).toBe(
      'You already asked Bob for group Evil [2J team. You will be notified of their decision.'
    )
  })

  test('still lists and answers when your outgoing requests cannot be loaded', async () => {
    const { ctx, shown, toasts } = fakeContext(['Team OpenAI'])
    const { fetchImpl } = server([usable, pending], undefined, () =>
      Response.json(
        { error: { code: 'internal', message: 'boom' } },
        { status: 500 }
      )
    )

    await runCommand(ctx, ENV, fetchImpl, borrow)

    expect(shown[0]?.options?.map((option) => option.footer)).toEqual([
      'ready, Ask',
      'requested',
    ])
    expect(toasts).toEqual([
      {
        title: 'Team OpenAI',
        message:
          'You already asked Bob. You will be notified of their decision.',
        variant: 'info',
      },
    ])
  })

  test('Ask sends the chosen model, period and USD limit with an Idempotency-Key', async () => {
    const { ctx, shown, toasts } = fakeContext([
      'Bob Anthropic',
      'Claude Haiku 4.5',
      '7 days',
      '$5',
      'Send request',
      '',
      true,
    ])
    const { fetchImpl, requests } = server([item()])
    const before = Date.now()

    await runCommand(ctx, ENV, fetchImpl, borrow)

    const post = posts(requests)[0]!
    expect(post.headers.get('Idempotency-Key')).toMatch(/^[0-9a-f-]{36}$/)
    const body = await post.json()
    expect(body).toMatchObject({
      provider_id: 'prov_1',
      terms: {
        models: ['claude-haiku-4-5'],
        usd_limit: { amount: '5', currency: 'USD' },
      },
    })
    const endsAt = Date.parse(body.terms.ends_at)
    expect(endsAt - before).toBeGreaterThanOrEqual(7 * 86_400_000)
    expect(endsAt - Date.now()).toBeLessThanOrEqual(7 * 86_400_000)
    expect(shown.find((dialog) => dialog.kind === 'confirm')?.message).toMatch(
      /^Ask Bob for claude-haiku-4-5 until .+ UTC, up to \$5\.00\?$/
    )
    expect(toasts).toEqual([
      {
        title: 'Request sent',
        message:
          'Asked Bob for access to Bob Anthropic. You will be notified of their decision.',
        variant: 'success',
      },
    ])
  })

  test('Ask on an ask share starts from its models, period and USD limit', async () => {
    const { ctx, shown } = fakeContext([
      'Bob Anthropic',
      'Claude Haiku 4.5',
      '7 days',
      '$10.00',
      'Send request',
      '',
      true,
    ])
    const terms = {
      ...share().terms,
      ends_at: new Date(Date.now() + 6.6 * 86_400_000).toISOString(),
      models: ['claude-haiku-4-5'],
    }
    const { fetchImpl, requests } = server([
      item({ share: share({ approval_mode: 'ask', terms }) }),
    ])

    await runCommand(ctx, ENV, fetchImpl, borrow)

    expect(
      shown
        .slice(1, 4)
        .map(({ kind, current, value }) => ({ kind, current, value }))
    ).toEqual([
      { kind: 'select', current: ['claude-haiku-4-5'], value: undefined },
      { kind: 'select', current: 7, value: undefined },
      { kind: 'prompt', current: undefined, value: '$10.00' },
    ])
    expect((await posts(requests)[0]!.json()).terms).toMatchObject({
      models: ['claude-haiku-4-5'],
      usd_limit: { amount: '10', currency: 'USD' },
    })
  })

  test('Ask on an ask share for every model starts on All models', async () => {
    const { ctx, shown } = fakeContext(['Bob Anthropic', undefined])
    const terms = {
      ends_at: new Date(Date.now() + 40 * 86_400_000).toISOString(),
      models: ['claude-haiku-4-5', 'claude-sonnet-4-5'],
    }
    const { fetchImpl } = server([
      item({ share: share({ approval_mode: 'ask', terms }) }),
    ])

    await runCommand(ctx, ENV, fetchImpl, borrow)

    expect(shown[1]?.options?.[0]?.title).toBe('All models')
    expect(shown[1]?.current).toEqual(['claude-sonnet-4-5', 'claude-haiku-4-5'])
  })

  test('Ask on an ask share for some models offers them as one row', async () => {
    const { ctx, shown } = fakeContext([
      'Bob Anthropic',
      'Shared models',
      '30 days',
      '',
      'Send request',
      '',
      true,
    ])
    const terms = {
      ends_at: new Date(Date.now() - 86_400_000).toISOString(),
      models: ['claude-haiku-4-5', 'claude-sonnet-4-5', 'gone'],
    }
    const { fetchImpl, requests } = server([
      item({
        provider: {
          ...item().provider,
          models: [...models, { id: 'claude-opus-4-1' }],
        },
        share: share({ approval_mode: 'ask', terms }),
      }),
    ])

    await runCommand(ctx, ENV, fetchImpl, borrow)

    expect(shown[1]?.options?.[0]).toMatchObject({
      title: 'Shared models',
      description: 'Claude Sonnet 4.5, Claude Haiku 4.5',
    })
    expect(shown[1]?.current).toEqual(['claude-sonnet-4-5', 'claude-haiku-4-5'])
    expect(shown[2]?.current).toBe(1)
    expect((await posts(requests)[0]!.json()).terms.models).toEqual([
      'claude-sonnet-4-5',
      'claude-haiku-4-5',
    ])
  })

  test('Ask without a share starts from no preselected terms', async () => {
    const { ctx, shown } = fakeContext([
      'Bob Anthropic',
      'All models',
      '1 day',
      '',
      'Send request',
      '',
      false,
    ])
    const { fetchImpl } = server([item()])

    await runCommand(ctx, ENV, fetchImpl, borrow)

    expect(
      shown.slice(1, 4).map(({ current, value }) => ({ current, value }))
    ).toEqual([
      { current: undefined, value: undefined },
      { current: undefined, value: undefined },
      { current: undefined, value: undefined },
    ])
  })

  test('Ask on a paused share starts from its models, period and USD limit', async () => {
    const { ctx, shown } = fakeContext([
      'Bob Anthropic',
      'Claude Haiku 4.5',
      '7 days',
      '$10.00',
      'Send request',
      '',
      undefined,
    ])
    const terms = {
      ...share().terms,
      ends_at: new Date(Date.now() + 6.6 * 86_400_000).toISOString(),
      models: ['claude-haiku-4-5'],
    }
    const { fetchImpl } = server([
      item({ share: share({ status: 'paused', terms }) }),
    ])

    await runCommand(ctx, ENV, fetchImpl, borrow)

    expect(
      shown
        .slice(1, 4)
        .map(({ kind, current, value }) => ({ kind, current, value }))
    ).toEqual([
      { kind: 'select', current: ['claude-haiku-4-5'], value: undefined },
      { kind: 'select', current: 7, value: undefined },
      { kind: 'prompt', current: undefined, value: '$10.00' },
    ])
  })

  test('Ask on a revoked share starts from no preselected terms', async () => {
    const { ctx, shown } = fakeContext([
      'Bob Anthropic',
      'All models',
      '1 day',
      undefined,
    ])
    const { fetchImpl } = server([
      item({ share: share({ status: 'revoked' }) }),
    ])

    await runCommand(ctx, ENV, fetchImpl, borrow)

    expect(
      shown.slice(1, 4).map(({ current, value }) => ({ current, value }))
    ).toEqual([
      { current: undefined, value: undefined },
      { current: undefined, value: undefined },
      { current: undefined, value: undefined },
    ])
  })

  test('lists a model by its id once when it has no display name', async () => {
    const { ctx, shown } = fakeContext(['Bob Anthropic', undefined])
    const { fetchImpl } = server([
      item({
        provider: {
          ...item().provider,
          models: [
            { id: 'ts-mock-priced' },
            { id: 'claude-haiku-4-5', display_name: 'Claude Haiku 4.5' },
          ],
        },
      }),
    ])

    await runCommand(ctx, ENV, fetchImpl, borrow)

    expect(
      shown[1]?.options?.map(({ title, description }) => ({
        title,
        description,
      }))
    ).toEqual([
      { title: 'All models', description: '2 models' },
      { title: 'ts-mock-priced', description: undefined },
      { title: 'Claude Haiku 4.5', description: 'claude-haiku-4-5' },
    ])
  })

  test('a provider with no models cannot be asked for', async () => {
    const { ctx, shown, toasts } = fakeContext(['Bob Anthropic'])
    const { fetchImpl, requests } = server([
      item({ provider: { ...item().provider, models: [] } }),
    ])

    await runCommand(ctx, ENV, fetchImpl, borrow)

    expect(shown).toHaveLength(1)
    expect(posts(requests)).toEqual([])
    expect(toasts.map((toast) => toast.message)).toEqual([
      'This provider lists no models that can be shared.',
    ])
  })

  test('offers no All models row above 100 models', async () => {
    const many = Array.from({ length: 101 }, (_, i) => ({ id: `m-${i}` }))
    const { ctx, shown } = fakeContext(['Bob Anthropic', undefined])
    const { fetchImpl } = server([
      item({ provider: { ...item().provider, models: many } }),
    ])

    await runCommand(ctx, ENV, fetchImpl, borrow)

    const titles = shown[1]?.options?.map((option) => option.title) ?? []
    expect(titles).toHaveLength(101)
    expect(titles).not.toContain('All models')
  })

  test('leaves out model ids the contract rejects', async () => {
    const { ctx, shown } = fakeContext([
      'Bob Anthropic',
      'All models',
      '1 day',
      '',
      'Send request',
      '',
      true,
    ])
    const { fetchImpl, requests } = server([
      item({
        provider: {
          ...item().provider,
          models: [{ id: 'm-ok' }, { id: '' }, { id: 'x'.repeat(129) }],
        },
      }),
    ])

    await runCommand(ctx, ENV, fetchImpl, borrow)

    expect(shown[1]?.options?.map((option) => option.title)).toEqual([
      'All models',
      'm-ok',
    ])
    const { terms } = await posts(requests)[0]!.json()
    expect(terms.models).toEqual(['m-ok'])
  })

  test('Ask through a group sends its group_id and names the group', async () => {
    const { ctx, shown } = fakeContext([
      'Bob Anthropic',
      'All models',
      '1 day',
      '',
      'Send request',
      '',
      true,
    ])
    const { fetchImpl, requests } = server([
      item({ via: { type: 'group', id: 'g_1', display_name: 'Alpha team' } }),
    ])

    await runCommand(ctx, ENV, fetchImpl, borrow)

    expect(await posts(requests)[0]!.json()).toMatchObject({
      provider_id: 'prov_1',
      group_id: 'g_1',
    })
    expect(shown.find((dialog) => dialog.kind === 'confirm')?.message).toMatch(
      /^Ask Bob for group Alpha team for /
    )
  })

  test('Ask through a group without a display name names it by its id, stripped of terminal escapes, and sends the id as is', async () => {
    const asked = async (id: string) => {
      const { ctx, shown } = fakeContext([
        'Bob Anthropic',
        'All models',
        '1 day',
        '',
        'Send request',
        '',
        true,
      ])
      const { fetchImpl, requests } = server([
        item({ via: { type: 'group', id, display_name: '' } }),
      ])
      await runCommand(ctx, ENV, fetchImpl, borrow)
      return {
        sent: await posts(requests)[0]!.json(),
        message: shown.find((dialog) => dialog.kind === 'confirm')?.message,
      }
    }

    const plainId = await asked('g_1')
    expect(plainId.sent).toMatchObject({ group_id: 'g_1' })
    expect(plainId.message).toMatch(/^Ask Bob for group g_1 for /)
    const evilId = await asked('g\u001b[2J\nevil\u202e')
    expect(evilId.sent).toMatchObject({ group_id: 'g\u001b[2J\nevil\u202e' })
    expect(evilId.message).toMatch(/^Ask Bob for group g \[2J evil for /)
  })

  test('Ask through a friendship sends no group_id', async () => {
    const { ctx } = fakeContext([
      'Bob Anthropic',
      'All models',
      '1 day',
      '',
      'Send request',
      '',
      true,
    ])
    const { fetchImpl, requests } = server([item()])

    await runCommand(ctx, ENV, fetchImpl, borrow)

    expect(await posts(requests)[0]!.json()).not.toHaveProperty('group_id')
  })

  test('Ask for all models with a blank limit sends no USD cap', async () => {
    const { ctx } = fakeContext([
      'Bob Anthropic',
      'All models',
      '1 day',
      '  ',
      'Send request',
      '',
      true,
    ])
    const { fetchImpl, requests } = server([item()])

    await runCommand(ctx, ENV, fetchImpl, borrow)

    const { terms } = await posts(requests)[0]!.json()
    expect(terms.models).toEqual(['claude-sonnet-4-5', 'claude-haiku-4-5'])
    expect(terms).not.toHaveProperty('usd_limit')
  })

  test('Ask sends the optional message, trimmed', async () => {
    const { ctx, shown } = fakeContext([
      'Bob Anthropic',
      'All models',
      '1 day',
      '',
      'Send request',
      '  For the Friday demo  ',
      true,
    ])
    const { fetchImpl, requests } = server([item()])

    await runCommand(ctx, ENV, fetchImpl, borrow)

    expect(shown[5]).toEqual({
      kind: 'prompt',
      title: 'Message (optional)',
      description: 'Sent to Bob with your request. Up to 500 characters.',
    })
    expect((await posts(requests)[0]!.json()).message).toBe(
      'For the Friday demo'
    )
  })

  test('Ask with a blank message sends no message field', async () => {
    const { ctx } = fakeContext([
      'Bob Anthropic',
      'All models',
      '1 day',
      '',
      'Send request',
      '   ',
      true,
    ])
    const { fetchImpl, requests } = server([item()])

    await runCommand(ctx, ENV, fetchImpl, borrow)

    expect(await posts(requests)[0]!.json()).not.toHaveProperty('message')
  })

  test('a message over 500 characters is reported before anything is sent', async () => {
    const { ctx, toasts } = fakeContext([
      'Bob Anthropic',
      'All models',
      '1 day',
      '',
      'Send request',
      'x'.repeat(501),
    ])
    const { fetchImpl, requests } = server([item()])

    await runCommand(ctx, ENV, fetchImpl, borrow)

    expect(posts(requests)).toEqual([])
    expect(toasts.map((toast) => toast.message)).toEqual([
      'Message must be 500 characters or fewer.',
    ])
  })

  test('a message counts characters, not UTF-16 units, as the contract does', async () => {
    const { ctx } = fakeContext([
      'Bob Anthropic',
      'All models',
      '1 day',
      '',
      'Send request',
      '\u{1f600}'.repeat(500),
      true,
    ])
    const { fetchImpl, requests } = server([item()])

    await runCommand(ctx, ENV, fetchImpl, borrow)

    expect((await posts(requests)[0]!.json()).message).toBe(
      '\u{1f600}'.repeat(500)
    )
  })

  test('cancelling the message prompt sends nothing', async () => {
    const { ctx, toasts } = fakeContext([
      'Bob Anthropic',
      'All models',
      '1 day',
      '',
      'Send request',
      undefined,
    ])
    const { fetchImpl, requests } = server([item()])

    await runCommand(ctx, ENV, fetchImpl, borrow)

    expect(posts(requests)).toEqual([])
    expect(toasts).toEqual([])
  })

  test('cancelling the confirmation sends nothing', async () => {
    const { ctx, toasts } = fakeContext([
      'Bob Anthropic',
      'All models',
      '1 day',
      '',
      'Send request',
      '',
      false,
    ])
    const { fetchImpl, requests } = server([item()])

    await runCommand(ctx, ENV, fetchImpl, borrow)

    expect(posts(requests)).toEqual([])
    expect(toasts).toEqual([])
  })

  test('Send request sends exactly the body Ask sent before Advanced', async () => {
    const { ctx, shown } = fakeContext([
      'Bob Anthropic',
      'Claude Haiku 4.5',
      '7 days',
      '$5',
      'Send request',
      '',
      true,
    ])
    const { fetchImpl, requests } = server([item()])

    await runCommand(ctx, ENV, fetchImpl, borrow)

    expect(shown[4]).toMatchObject({
      kind: 'select',
      title: 'More terms?',
      options: [{ title: 'Send request' }, { title: ADVANCED }],
    })
    const body = await posts(requests)[0]!.json()
    expect(Object.keys(body)).toEqual(['provider_id', 'terms'])
    expect(Object.keys(body.terms)).toEqual(['ends_at', 'models', 'usd_limit'])
  })

  test('Ask on an ask share sends its request limit and output cap when Advanced is skipped', async () => {
    const { ctx, shown } = fakeContext([
      'Bob Anthropic',
      'Claude Sonnet 4.5',
      '7 days',
      '$10.00',
      'Send request',
      '',
      true,
    ])
    const terms = {
      ...share().terms,
      request_limit: 100,
      max_output_tokens: 2000,
    }
    const { fetchImpl, requests } = server([
      item({ share: share({ approval_mode: 'ask', terms }) }),
    ])

    await runCommand(ctx, ENV, fetchImpl, borrow)

    const body = await posts(requests)[0]!.json()
    expect(Object.keys(body.terms)).toEqual([
      'ends_at',
      'models',
      'usd_limit',
      'request_limit',
      'max_output_tokens',
    ])
    expect(body.terms).toMatchObject({
      request_limit: 100,
      max_output_tokens: 2000,
    })
    expect(
      shown.find((dialog) => dialog.kind === 'confirm')?.message
    ).toEndWith(
      'up to $10.00, at most 100 requests, at most 2000 output tokens per request?'
    )
  })

  test('Ask on a chatgpt_codex share neither offers nor sends an output cap', async () => {
    const terms = {
      ...share().terms,
      request_limit: 100,
      max_output_tokens: 2000,
    }
    const shared = share({ approval_mode: 'ask', terms })
    const codexItem = item({
      provider: { ...item().provider, kind: 'chatgpt_codex' },
      share: {
        ...shared,
        provider: { ...shared.provider, kind: 'chatgpt_codex' },
      },
    })

    const skipped = fakeContext([
      'Bob Anthropic',
      'Claude Sonnet 4.5',
      '7 days',
      '$10.00',
      'Send request',
      '',
      true,
    ])
    const plain = server([codexItem])
    await runCommand(skipped.ctx, ENV, plain.fetchImpl, borrow)
    expect(skipped.shown[4]?.options?.map((option) => option.title)).toEqual([
      'Send request',
      'Advanced: start time, request limit',
    ])
    expect((await posts(plain.requests)[0]!.json()).terms).toEqual({
      ends_at: expect.any(String),
      models: ['claude-sonnet-4-5'],
      usd_limit: { amount: '10', currency: 'USD' },
      request_limit: 100,
    })

    const advanced = fakeContext([
      'Bob Anthropic',
      'Claude Sonnet 4.5',
      '7 days',
      '$10.00',
      'Advanced: start time, request limit',
      '',
      '100',
      '',
      true,
    ])
    const asked = server([codexItem])
    await runCommand(advanced.ctx, ENV, asked.fetchImpl, borrow)
    expect(
      advanced.shown
        .filter((dialog) => dialog.kind === 'prompt')
        .map((dialog) => dialog.title)
    ).toEqual([
      'USD limit',
      'Start time (optional)',
      'Request limit (optional)',
      'Message (optional)',
    ])
    expect((await posts(asked.requests)[0]!.json()).terms).not.toHaveProperty(
      'max_output_tokens'
    )
  })

  test('Ask on an ask share without request or output limits sends the same body as before', async () => {
    const { ctx } = fakeContext([
      'Bob Anthropic',
      'Claude Sonnet 4.5',
      '7 days',
      '$10.00',
      'Send request',
      '',
      true,
    ])
    const { fetchImpl, requests } = server([
      item({ share: share({ approval_mode: 'ask' }) }),
    ])

    await runCommand(ctx, ENV, fetchImpl, borrow)

    const body = await posts(requests)[0]!.json()
    expect(Object.keys(body)).toEqual(['provider_id', 'terms'])
    expect(Object.keys(body.terms)).toEqual(['ends_at', 'models', 'usd_limit'])
  })

  test("Advanced on a scheduled ask share starts from the share's start, request limit and output cap", async () => {
    const start = Math.floor((Date.now() + 3 * DAY_MS) / 60_000) * 60_000
    const { ctx, shown } = fakeContext([
      'Bob Anthropic',
      'Claude Sonnet 4.5',
      '7 days',
      '$10.00',
      ADVANCED,
      utcMinute(start),
      '100',
      '',
      '',
      true,
    ])
    const terms = {
      ...share().terms,
      starts_at: new Date(start).toISOString(),
      request_limit: 100,
      max_output_tokens: 2000,
    }
    const { fetchImpl, requests } = server([
      item({
        share: share({ status: 'scheduled', approval_mode: 'ask', terms }),
      }),
    ])

    await runCommand(ctx, ENV, fetchImpl, borrow)

    expect(
      shown.slice(5, 8).map(({ title, value }) => ({ title, value }))
    ).toEqual([
      { title: 'Start time (optional)', value: utcMinute(start) },
      { title: 'Request limit (optional)', value: '100' },
      { title: 'Output cap (optional)', value: '2000' },
    ])
    const sent = (await posts(requests)[0]!.json()).terms
    expect(sent).toMatchObject({
      starts_at: new Date(start).toISOString(),
      request_limit: 100,
    })
    expect(sent).not.toHaveProperty('max_output_tokens')
  })

  test('Advanced prefills limits that are not numbers as ?', async () => {
    const { ctx, shown } = fakeContext([
      'Bob Anthropic',
      'Claude Sonnet 4.5',
      '7 days',
      '$10.00',
      ADVANCED,
      '',
      '',
      undefined,
    ])
    const terms = {
      ...share().terms,
      request_limit: HOSTILE as unknown as number,
      max_output_tokens: null as unknown as number,
    }
    const { fetchImpl } = server([
      item({ share: share({ approval_mode: 'ask', terms }) }),
    ])

    await runCommand(ctx, ENV, fetchImpl, borrow)

    expect(
      shown
        .filter((dialog) => dialog.kind === 'prompt')
        .slice(2)
        .map(({ title, value }) => ({ title, value }))
    ).toEqual([
      { title: 'Request limit (optional)', value: '?' },
      { title: 'Output cap (optional)', value: '?' },
    ])
  })

  test('Advanced does not offer a share start that has passed', async () => {
    const { ctx, shown } = fakeContext([
      'Bob Anthropic',
      'Claude Sonnet 4.5',
      '7 days',
      '$10.00',
      ADVANCED,
      undefined,
    ])
    const terms = { ...share().terms, starts_at: '2026-01-01T00:00:00Z' }
    const { fetchImpl } = server([
      item({ share: share({ approval_mode: 'ask', terms }) }),
    ])

    await runCommand(ctx, ENV, fetchImpl, borrow)

    expect(shown[5]).toMatchObject({ title: 'Start time (optional)' })
    expect(shown[5]).not.toHaveProperty('value')
  })

  test('Advanced sends a start time, request limit and output cap, the period counted from the start', async () => {
    const start = Math.floor((Date.now() + 2 * DAY_MS) / 60_000) * 60_000
    const end = start + 7 * DAY_MS
    const { ctx, shown } = fakeContext([
      'Bob Anthropic',
      'All models',
      '7 days',
      '',
      ADVANCED,
      utcMinute(start),
      '100',
      '2000',
      '',
      true,
    ])
    const { fetchImpl, requests } = server([item()])

    await runCommand(ctx, ENV, fetchImpl, borrow)

    expect(
      shown.slice(5, 8).map(({ kind, title }) => ({ kind, title }))
    ).toEqual([
      { kind: 'prompt', title: 'Start time (optional)' },
      { kind: 'prompt', title: 'Request limit (optional)' },
      { kind: 'prompt', title: 'Output cap (optional)' },
    ])
    expect((await posts(requests)[0]!.json()).terms).toEqual({
      ends_at: new Date(end).toISOString(),
      models: ['claude-sonnet-4-5', 'claude-haiku-4-5'],
      starts_at: new Date(start).toISOString(),
      request_limit: 100,
      max_output_tokens: 2000,
    })
    expect(shown.find((dialog) => dialog.kind === 'confirm')?.message).toBe(
      `Ask Bob for claude-sonnet-4-5, claude-haiku-4-5 from ${utcMinute(start)} UTC until ${utcMinute(end)} UTC, with no USD cap, at most 100 requests, at most 2000 output tokens per request?`
    )
  })

  test('Advanced with every field left blank sends none of them', async () => {
    const { ctx } = fakeContext([
      'Bob Anthropic',
      'Claude Haiku 4.5',
      '7 days',
      '$5',
      ADVANCED,
      '',
      '  ',
      '',
      '',
      true,
    ])
    const { fetchImpl, requests } = server([item()])

    await runCommand(ctx, ENV, fetchImpl, borrow)

    const body = await posts(requests)[0]!.json()
    expect(Object.keys(body)).toEqual(['provider_id', 'terms'])
    expect(Object.keys(body.terms)).toEqual(['ends_at', 'models', 'usd_limit'])
  })

  test('Advanced asks again for an invalid value, with the reason and the typed text', async () => {
    const { ctx, shown } = fakeContext([
      'Bob Anthropic',
      'All models',
      '1 day',
      '',
      ADVANCED,
      'tomorrow',
      '2099-02-30 10:00',
      '',
      '0',
      '1.5',
      '1000000001',
      '1000000000',
      '1000001',
      '1000000',
      '',
      true,
    ])
    const { fetchImpl, requests } = server([item()])

    await runCommand(ctx, ENV, fetchImpl, borrow)

    const startError =
      'Enter a UTC time as YYYY-MM-DD HH:MM, or leave it blank.'
    const requestError =
      'Enter a whole number from 1 to 1000000000, or leave it blank.'
    const outputError =
      'Enter a whole number from 1 to 1000000, or leave it blank.'
    expect(
      shown
        .slice(5, 14)
        .map(({ description, value }) => ({ description, value }))
    ).toEqual([
      {
        description:
          'In UTC, as YYYY-MM-DD HH:MM. Leave blank to start when accepted.',
        value: undefined,
      },
      { description: startError, value: 'tomorrow' },
      { description: startError, value: '2099-02-30 10:00' },
      {
        description: 'Most requests you may send. Leave blank for no limit.',
        value: undefined,
      },
      { description: requestError, value: '0' },
      { description: requestError, value: '1.5' },
      { description: requestError, value: '1000000001' },
      {
        description: 'Most output tokens per request. Leave blank for no cap.',
        value: undefined,
      },
      { description: outputError, value: '1000001' },
    ])
    const { terms } = await posts(requests)[0]!.json()
    expect(terms).not.toHaveProperty('starts_at')
    expect(terms.request_limit).toBe(1_000_000_000)
    expect(terms.max_output_tokens).toBe(1_000_000)
  })

  test('Advanced refuses a start time in the past', async () => {
    const { ctx, shown } = fakeContext([
      'Bob Anthropic',
      'All models',
      '1 day',
      '',
      ADVANCED,
      utcMinute(Date.now() - 60_000),
      '',
      '',
      '',
      '',
      true,
    ])
    const { fetchImpl, requests } = server([item()])

    await runCommand(ctx, ENV, fetchImpl, borrow)

    expect(shown[6]?.description).toBe('The start time must be in the future.')
    expect((await posts(requests)[0]!.json()).terms).not.toHaveProperty(
      'starts_at'
    )
  })

  test('cancelling More terms or an Advanced prompt sends nothing', async () => {
    for (const answers of [
      [undefined],
      [ADVANCED, undefined],
      [ADVANCED, '', undefined],
      [ADVANCED, '', '', undefined],
    ]) {
      const { ctx, toasts } = fakeContext([
        'Bob Anthropic',
        'All models',
        '1 day',
        '',
        ...answers,
      ])
      const { fetchImpl, requests } = server([item()])

      await runCommand(ctx, ENV, fetchImpl, borrow)

      expect(posts(requests)).toEqual([])
      expect(toasts).toEqual([])
    }
  })

  test('an invalid USD limit is reported before anything is sent', async () => {
    const { ctx, toasts } = fakeContext([
      'Bob Anthropic',
      'All models',
      '1 day',
      '-3',
    ])
    const { fetchImpl, requests } = server([item()])

    await runCommand(ctx, ENV, fetchImpl, borrow)

    expect(posts(requests)).toEqual([])
    expect(toasts.map((toast) => toast.message)).toEqual([
      'Enter a USD limit above $0, such as 5 or 12.50, or leave it blank.',
    ])
  })

  test('a rejected request shows the server message, cleaned of control characters', async () => {
    const { ctx, toasts } = fakeContext([
      'Bob Anthropic',
      'All models',
      '1 day',
      '',
      'Send request',
      '',
      true,
    ])
    const rejection = {
      error: {
        code: 'validation_failed',
        message: 'ends_at\u001b[31m is too far away',
      },
    }
    const { fetchImpl } = server([item()], () =>
      Response.json(rejection, { status: 400 })
    )

    await runCommand(ctx, ENV, fetchImpl, borrow)

    expect(toasts.map((toast) => toast.message)).toEqual([
      'The server rejected the request: ends_at [31m is too far away',
    ])
  })

  test('an empty list says nothing is shared yet', async () => {
    const { ctx, shown, toasts } = fakeContext()
    const { fetchImpl } = server([])

    await runCommand(ctx, ENV, fetchImpl, borrow)

    expect(shown).toEqual([])
    expect(toasts[0]?.message).toBe(
      'Nothing is shared with you yet. Add friends on the dashboard or with /friends, or ask to be added to a group.'
    )
  })

  test('says when only the first page is shown', async () => {
    const { ctx, shown } = fakeContext([undefined])
    const { fetchImpl } = stubFetch(() =>
      Response.json({ items: [item()], next_cursor: 'c2' })
    )

    await runCommand(ctx, ENV, fetchImpl, borrow)

    expect(shown[0]?.title).toBe('Shared with you (first 1)')
  })
})

describe('toOption', () => {
  test('strips terminal escapes and bidi overrides from names other users chose', () => {
    const option = toOption(
      item({
        owner: { ...bob, display_name: 'Eve\u001b]0;pwned\u0007' },
        provider: { ...item().provider, display_name: '\u202eevil' },
      })
    )

    expect(option.title).toBe('evil')
    expect(option.description).toStartWith('from Eve ]0;pwned ·')
  })

  test('names a provider without a display name by its id, stripped of terminal escapes', () => {
    const named = (id: string) =>
      toOption(item({ provider: { ...item().provider, id, display_name: '' } }))
        .title

    expect(named('prov_1')).toBe('prov_1')
    expect(named('prov\u001b[2J\nevil\u202e')).toBe('prov [2J evil')
  })

  test('names a group without a display name by its id, stripped of terminal escapes', () => {
    const category = (id: string) =>
      toOption(item({ via: { type: 'group', id, display_name: '' } })).category

    expect(category('g_1')).toBe('Group: g_1')
    expect(category('g\u001b[2J\nevil\u202e')).toBe('Group: g [2J evil')
  })

  test('names an owner without a display name by handle', () => {
    const option = toOption(item({ owner: { ...bob, display_name: '' } }))
    expect(option.description).toStartWith('from bob ·')
  })

  test('shows request counts that are not numbers as ?', () => {
    const left = (request_limit: unknown, requests_used: unknown) =>
      toOption(
        item({
          share: share({
            requests_used: requests_used as number,
            terms: { ...share().terms, request_limit: request_limit as number },
          }),
        })
      ).description

    for (const bad of NOT_NUMBERS) {
      expect(left(bad, bad)).toContain('· ? of ? requests left ·')
      expect(left(10, bad)).toContain('· ? of 10 requests left ·')
      expect(left(bad, 3)).toContain('· ? of ? requests left ·')
    }
    expect(left(10, 3)).toContain('· 7 of 10 requests left ·')
  })

  test('marks a paused share as needing a new Ask', () => {
    expect(toOption(item({ share: share({ status: 'paused' }) })).footer).toBe(
      'paused, Ask'
    )
  })

  test('marks an ask share as on request until it is requested', () => {
    const onRequest = item({ share: share({ approval_mode: 'ask' }) })
    expect(toOption(onRequest).footer).toBe('on request')
    expect(toOption({ ...onRequest, pending_request_id: 'req_1' }).footer).toBe(
      'requested'
    )
    expect(toOption(item()).footer).toBe('Ask')
  })
})

describe('askTerms', () => {
  test('mirrors the contract bounds on models', () => {
    const many = Array.from({ length: 101 }, (_, index) => `m${index}`)
    expect(() => askTerms(many, 1, '', NOW)).toThrow('at most 100 models')
    expect(askTerms(many.slice(0, 100), 1, '', NOW).models).toHaveLength(100)
    expect(() => askTerms(['x'.repeat(129)], 1, '', NOW)).toThrow(
      'longer than 128 characters'
    )
    expect(askTerms(['\u{1f600}'.repeat(128)], 1, '', NOW).models).toEqual([
      '\u{1f600}'.repeat(128),
    ])
  })

  test('ends the share the chosen number of days from now', () => {
    expect(askTerms(['m'], 30, '', NOW)).toEqual({
      ends_at: '2027-01-03T10:00:00.000Z',
      models: ['m'],
    })
  })

  test('rejects zero and malformed limits', () => {
    expect(() => askTerms(['m'], 1, '0', NOW)).toThrow(
      'Enter a USD limit above $0'
    )
    expect(() => askTerms(['m'], 1, '1e3', NOW)).toThrow(
      'Enter a USD limit above $0'
    )
    expect(() => askTerms(['m'], 1, '1000000000', NOW)).toThrow(
      'Enter a USD limit above $0'
    )
    expect(askTerms(['m'], 1, '999999999.5', NOW).usd_limit).toEqual({
      amount: '999999999.5',
      currency: 'USD',
    })
  })
})

describe('/borrow reloads the models after each action that succeeds', () => {
  const ASK = ['Bob Anthropic', 'All models', '1 day', '', 'Send request', '']

  async function reloadsAfter(
    answers: (string | boolean | undefined)[],
    fetchImpl: typeof fetch
  ) {
    const { ctx } = fakeContext(answers)
    let reloads = 0
    await runCommand(ctx, ENV, fetchImpl, (ui, client) =>
      borrow(ui, client, { reloadModels: () => reloads++ })
    )
    return reloads
  }

  test('an ask', async () => {
    expect(await reloadsAfter([...ASK, true], server([item()]).fetchImpl)).toBe(
      1
    )
  })

  test.each(['Accept', 'Decline'])('a counter-offer %s', async (decision) => {
    const answers = ['Team OpenAI', decision, true]
    expect(await reloadsAfter(answers, counterServer().fetchImpl)).toBe(1)
  })

  test('not a rejected ask', async () => {
    const { fetchImpl } = server([item()], () =>
      Response.json(
        { error: { code: 'conflict', message: 'x' } },
        { status: 409 }
      )
    )
    expect(await reloadsAfter([...ASK, true], fetchImpl)).toBe(0)
  })

  test('not a cancelled ask', async () => {
    expect(
      await reloadsAfter([...ASK, false], server([item()]).fetchImpl)
    ).toBe(0)
  })
})
