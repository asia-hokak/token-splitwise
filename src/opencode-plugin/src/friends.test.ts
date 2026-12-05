import type { components } from '@token-splitwise/sdk'
import { describe, expect, test } from 'bun:test'
import { PAGE_LIMIT } from './format'
import { friends } from './friends'
import {
  ENV,
  HOSTILE,
  expectNeutralised,
  fakeContext,
  onePerPage,
  posts,
  stubFetch,
} from './test-support'
import { runCommand } from './tui'

type FriendRequest = components['schemas']['FriendRequest']
type Group = components['schemas']['Group']
type GroupMember = components['schemas']['GroupMember']

const me = { id: 'u_alice', handle: 'alice', display_name: 'Alice' }
const bob = { id: 'u_bob', handle: 'bob', display_name: 'Bob' }
const carol = { id: 'u_carol', handle: 'carol', display_name: 'Carol' }
const dave = { id: 'u_dave', handle: 'dave', display_name: 'Dave' }
const SINCE = '2026-12-01T00:00:00Z'

const fromCarol: FriendRequest = {
  id: 'fr_1',
  from: carol,
  to: me,
  status: 'pending',
  created_at: SINCE,
}
const toDave: FriendRequest = {
  id: 'fr_2',
  from: me,
  to: dave,
  status: 'pending',
  created_at: SINCE,
}

function group(overrides: Partial<Group> = {}): Group {
  return {
    id: 'g_1',
    name: 'Alpha team',
    member_count: 2,
    my_role: 'member',
    created_at: SINCE,
    ...overrides,
  }
}

function member(
  user: typeof me,
  role: GroupMember['role'] = 'member'
): GroupMember {
  return { user, role, joined_at: SINCE }
}

const notFound = () =>
  Response.json(
    { error: { code: 'not_found', message: 'not found' } },
    { status: 404 }
  )

interface Fixture {
  incoming?: FriendRequest[]
  outgoing?: FriendRequest[]
  friendList?: (typeof me)[]
  groups?: Group[]
  members?: GroupMember[]
  paged?: boolean
  onWrite?: (
    request: Request
  ) => Response | undefined | Promise<Response | undefined>
}

function server({
  incoming = [],
  outgoing = [],
  friendList = [],
  groups = [],
  members = [],
  paged = false,
  onWrite = () => undefined,
}: Fixture = {}) {
  return stubFetch(async (request) => {
    const page = (items: unknown[]) =>
      paged
        ? onePerPage(request, items)
        : Response.json({ items, next_cursor: null })
    const url = new URL(request.url)
    const route = `${request.method} ${url.pathname}`
    if (request.method !== 'GET') return (await onWrite(request)) ?? notFound()
    if (route === 'GET /api/me')
      return Response.json({ ...me, created_at: SINCE })
    if (route === 'GET /api/friend-requests')
      return page(
        url.searchParams.get('direction') === 'outgoing' ? outgoing : incoming
      )
    if (route === 'GET /api/friends')
      return page(
        friendList.map((user) => ({
          user,
          since: SINCE,
          net: { amount: '0', currency: 'USD' },
        }))
      )
    if (route === 'GET /api/groups') return page(groups)
    if (route === 'GET /api/groups/g_1/members') return page(members)
    return notFound()
  })
}

function writes(requests: Request[]) {
  return requests
    .filter((request) => request.method !== 'GET')
    .map((request) => `${request.method} ${new URL(request.url).pathname}`)
}

async function bodies(requests: Request[]) {
  return Promise.all(posts(requests).map((request) => request.json()))
}

function messages(toasts: { message: string }[]) {
  return toasts.map((toast) => toast.message)
}

describe('/friends menu', () => {
  test('lists the four views and counts incoming requests in the title', async () => {
    const { ctx, shown } = fakeContext([undefined])
    const { fetchImpl, requests } = server({ incoming: [fromCarol, fromCarol] })

    await runCommand(ctx, ENV, fetchImpl, friends)

    expect(requests.map((request) => new URL(request.url).search)).toEqual([
      `?direction=incoming&limit=${PAGE_LIMIT}`,
    ])
    expect(shown[0]?.title).toBe('Friends · 2 incoming requests')
    expect(
      shown[0]?.options?.map(({ title, description }) => [title, description])
    ).toEqual([
      ['Friend requests', '2 waiting for you'],
      ['Add a friend', 'Send a request by handle'],
      ['Friends', 'See or remove a friend'],
      ['Groups', 'Members and new groups'],
    ])
  })

  test('without incoming requests the title is plain', async () => {
    const { ctx, shown } = fakeContext([undefined])

    await runCommand(ctx, ENV, server().fetchImpl, friends)

    expect(shown[0]?.title).toBe('Friends')
  })

  test('without a session offers Open settings and sends nothing', async () => {
    const { ctx, shown } = fakeContext([undefined])
    const { fetchImpl, requests } = server()

    await runCommand(
      ctx,
      { TOKEN_SPLITWISE_URL: ENV.TOKEN_SPLITWISE_URL },
      fetchImpl,
      friends
    )

    expect(shown[0]?.options?.map((option) => option.title)).toEqual([
      'Open settings',
    ])
    expect(requests).toEqual([])
  })

  test('an expired session gets the usual toast', async () => {
    const { ctx, shown, toasts } = fakeContext()
    const { fetchImpl } = stubFetch(() => Response.json({}, { status: 401 }))

    await runCommand(ctx, ENV, fetchImpl, friends)

    expect(shown).toEqual([])
    expect(messages(toasts)).toEqual([
      'Your Token Splitwise session expired or was revoked. Paste a new session token in /splitwise → Settings.',
    ])
  })
})

describe('/friends → Friend requests', () => {
  test.each([
    ['Accept', [], 'accept', 'You and Carol are now friends.'],
    ['Decline', [true], 'decline', "Declined Carol's request."],
  ])(
    '%s answers an incoming request',
    async (answer, confirm, decision, toast) => {
      const { ctx, shown, toasts } = fakeContext([
        'Friend requests',
        'Carol',
        answer,
        ...confirm,
      ])
      const { fetchImpl, requests } = server({
        incoming: [fromCarol],
        outgoing: [toDave],
        onWrite: () => Response.json({ ...fromCarol, status: 'accepted' }),
      })

      await runCommand(ctx, ENV, fetchImpl, friends)

      expect(
        shown[1]?.options?.map(({ title, description, category }) => ({
          title,
          description,
          category,
        }))
      ).toEqual([
        {
          title: 'Carol',
          description: '@carol · accept or decline',
          category: 'Incoming',
        },
        {
          title: 'Dave',
          description: '@dave · waiting for a reply',
          category: 'Sent',
        },
      ])
      expect(shown[2]?.options?.map((option) => option.title)).toEqual([
        'Accept',
        'Decline',
      ])
      expect(writes(requests)).toEqual([
        `POST /api/friend-requests/fr_1/${decision}`,
      ])
      expect(messages(toasts)).toEqual([toast])
    }
  )

  test('Decline asks first, as a danger confirm', async () => {
    const { ctx, shown } = fakeContext([
      'Friend requests',
      'Carol',
      'Decline',
      true,
    ])
    const { fetchImpl } = server({
      incoming: [fromCarol],
      onWrite: () => Response.json({ ...fromCarol, status: 'declined' }),
    })

    await runCommand(ctx, ENV, fetchImpl, friends)

    expect(shown[3]).toEqual({
      kind: 'confirm',
      title: "Decline Carol's friend request?",
      message: '@carol is not notified and can send you a new request later.',
      danger: true,
    })
  })

  test.each([false, undefined])(
    'a Decline not confirmed (%p) answers nothing',
    async (confirmed) => {
      const { ctx, shown, toasts } = fakeContext([
        'Friend requests',
        'Carol',
        'Decline',
        confirmed,
      ])
      const { fetchImpl, requests } = server({ incoming: [fromCarol] })

      await runCommand(ctx, ENV, fetchImpl, friends)

      expect(shown).toHaveLength(4)
      expect(writes(requests)).toEqual([])
      expect(toasts).toEqual([])
    }
  )

  test('lists and answers requests on later pages', async () => {
    const { ctx, shown, toasts } = fakeContext([
      'Friend requests',
      'Carol',
      'Accept',
    ])
    const { fetchImpl } = server({
      incoming: [{ ...fromCarol, id: 'fr_0', from: bob }, fromCarol],
      outgoing: [{ ...toDave, id: 'fr_3', to: me }, toDave],
      paged: true,
      onWrite: () => Response.json({ ...fromCarol, status: 'accepted' }),
    })

    await runCommand(ctx, ENV, fetchImpl, friends)

    expect(shown[0]?.title).toBe('Friends · 2 incoming requests')
    expect(shown[1]?.title).toBe('Friend requests')
    expect(shown[1]?.options?.map((option) => option.title)).toEqual([
      'Bob',
      'Carol',
      'Alice',
      'Dave',
    ])
    expect(messages(toasts)).toEqual(['You and Carol are now friends.'])
  })

  test('a sent request has no cancel: picking it sends nothing', async () => {
    const { ctx, shown, toasts } = fakeContext(['Friend requests', 'Dave'])
    const { fetchImpl, requests } = server({ outgoing: [toDave] })

    await runCommand(ctx, ENV, fetchImpl, friends)

    expect(shown).toHaveLength(2)
    expect(writes(requests)).toEqual([])
    expect(toasts).toEqual([])
  })

  test('with no requests either way it says so', async () => {
    const { ctx, shown, toasts } = fakeContext(['Friend requests'])

    await runCommand(ctx, ENV, server().fetchImpl, friends)

    expect(shown).toHaveLength(1)
    expect(messages(toasts)).toEqual([
      'No friend requests. Add a friend by handle.',
    ])
  })
})

describe('/friends → Add a friend', () => {
  test('sends the typed handle, without a leading @', async () => {
    const { ctx, toasts } = fakeContext(['Add a friend', ' @carol '])
    const { fetchImpl, requests } = server({
      onWrite: () => Response.json(fromCarol, { status: 201 }),
    })

    await runCommand(ctx, ENV, fetchImpl, friends)

    expect(writes(requests)).toEqual(['POST /api/friend-requests'])
    expect(await bodies(requests)).toEqual([{ handle: 'carol' }])
    expect(messages(toasts)).toEqual(['Friend request sent to @carol.'])
  })

  test('a malformed handle is refused on the prompt before sending', async () => {
    const { ctx, shown } = fakeContext(['Add a friend', 'Carol!', undefined])
    const { fetchImpl, requests } = server()

    await runCommand(ctx, ENV, fetchImpl, friends)

    expect(writes(requests)).toEqual([])
    expect(shown[2]).toEqual({
      kind: 'prompt',
      title: 'Add a friend',
      description:
        'Handle is 3 to 32 lowercase letters, digits or underscores.',
      value: 'Carol!',
    })
  })

  test.each([
    [404, 'not_found', 'No user has the handle @zed.'],
    [
      409,
      'conflict',
      "You're already friends with @zed or a request is pending.",
    ],
    [
      400,
      'validation_failed',
      'The server rejected the request: handle cannot send a friend request to yourself',
    ],
  ])(
    'HTTP %i is shown on the prompt, which keeps the handle',
    async (status, code, message) => {
      const { ctx, shown, toasts } = fakeContext([
        'Add a friend',
        'zed',
        undefined,
      ])
      const { fetchImpl } = server({
        onWrite: () =>
          Response.json(
            {
              error: {
                code,
                message: 'rejected',
                fields: { handle: 'cannot send a friend request to yourself' },
              },
            },
            { status }
          ),
      })

      await runCommand(ctx, ENV, fetchImpl, friends)

      expect(shown[2]).toEqual({
        kind: 'prompt',
        title: 'Add a friend',
        description: message,
        value: 'zed',
      })
      expect(toasts).toEqual([])
    }
  )

  test('a fixed handle after a field error is sent', async () => {
    const { ctx, toasts } = fakeContext(['Add a friend', 'zed', 'carol'])
    const { fetchImpl, requests } = server({
      onWrite: async (request) =>
        (await request.clone().json()).handle === 'carol'
          ? Response.json(fromCarol, { status: 201 })
          : undefined,
    })

    await runCommand(ctx, ENV, fetchImpl, friends)

    expect(await bodies(requests)).toEqual([
      { handle: 'zed' },
      { handle: 'carol' },
    ])
    expect(messages(toasts)).toEqual(['Friend request sent to @carol.'])
  })

  test('a rate limit is a toast, not a field error', async () => {
    const { ctx, shown, toasts } = fakeContext(['Add a friend', 'carol'])
    const { fetchImpl } = server({
      onWrite: () =>
        Response.json(
          { error: { code: 'rate_limited', message: 'slow down' } },
          { status: 429, headers: { 'Retry-After': '30' } }
        ),
    })

    await runCommand(ctx, ENV, fetchImpl, friends)

    expect(shown).toHaveLength(2)
    expect(messages(toasts)).toEqual(['Too many requests. Try again in 30 s.'])
  })
})

describe('/friends → Friends', () => {
  test('shows each friend by name and @handle', async () => {
    const { ctx, shown } = fakeContext(['Friends', undefined])

    await runCommand(
      ctx,
      ENV,
      server({ friendList: [bob, carol] }).fetchImpl,
      friends
    )

    expect(
      shown[1]?.options?.map(({ title, description }) => ({
        title,
        description,
      }))
    ).toEqual([
      { title: 'Bob', description: '@bob' },
      { title: 'Carol', description: '@carol' },
    ])
  })

  test('declining the confirmation removes no one', async () => {
    const { ctx, shown } = fakeContext(['Friends', 'Bob', false])
    const { fetchImpl, requests } = server({ friendList: [bob] })

    await runCommand(ctx, ENV, fetchImpl, friends)

    expect(shown[2]).toMatchObject({
      kind: 'confirm',
      title: 'Remove Bob?',
      danger: true,
    })
    expect(writes(requests)).toEqual([])
  })

  test.each([
    [204, 'Removed Bob.'],
    [404, 'Bob was already removed.'],
  ])('confirmed removal (HTTP %i)', async (status, toast) => {
    const { ctx, toasts } = fakeContext(['Friends', 'Bob', true])
    const { fetchImpl, requests } = server({
      friendList: [bob],
      onWrite: () =>
        status === 204 ? new Response(null, { status }) : notFound(),
    })

    await runCommand(ctx, ENV, fetchImpl, friends)

    expect(writes(requests)).toEqual(['DELETE /api/friends/u_bob'])
    expect(messages(toasts)).toEqual([toast])
  })

  test('with no friends it says so', async () => {
    const { ctx, shown, toasts } = fakeContext(['Friends'])

    await runCommand(ctx, ENV, server().fetchImpl, friends)

    expect(shown).toHaveLength(1)
    expect(messages(toasts)).toEqual(['No friends yet. Add one by handle.'])
  })
})

describe('/friends → Groups', () => {
  test('lists groups after Create a group, then the members', async () => {
    const { ctx, shown } = fakeContext(['Groups', 'Alpha team', undefined])
    const { fetchImpl } = server({
      groups: [group()],
      members: [member(bob, 'owner'), member(me)],
    })

    await runCommand(ctx, ENV, fetchImpl, friends)

    expect(
      shown[1]?.options?.map(({ title, description }) => ({
        title,
        description,
      }))
    ).toEqual([
      { title: 'Create a group', description: 'You become its owner' },
      { title: 'Alpha team', description: '2 members · member' },
    ])
    expect(shown[2]?.title).toBe('Alpha team')
    expect(
      shown[2]?.options?.map(({ title, description, footer }) => ({
        title,
        description,
        footer,
      }))
    ).toEqual([
      { title: 'Bob', description: '@bob · owner', footer: undefined },
      { title: 'Alice', description: '@alice · member', footer: 'leave' },
    ])
  })

  test('shows group and member roles from the server as plain text', async () => {
    const { ctx, shown } = fakeContext(['Groups', 'Alpha team', undefined])
    const { fetchImpl } = server({
      groups: [group({ my_role: HOSTILE as Group['my_role'] })],
      members: [member(bob, HOSTILE as GroupMember['role'])],
    })

    await runCommand(ctx, ENV, fetchImpl, friends)

    expectNeutralised(shown[1]?.options?.[1]?.description)
    expectNeutralised(shown[2]?.options?.[0]?.description)
  })

  test('shows a member count that is not a number as ?', async () => {
    const { ctx, shown } = fakeContext(['Groups', undefined])
    const { fetchImpl } = server({
      groups: [group({ member_count: HOSTILE as unknown as number })],
    })

    await runCommand(ctx, ENV, fetchImpl, friends)

    expect(shown[1]?.options?.[1]?.description).toBe('? members · member')
  })

  test('removing yourself is leaving the group, after a confirmation', async () => {
    const { ctx, shown, toasts } = fakeContext([
      'Groups',
      'Alpha team',
      'Alice',
      true,
    ])
    const { fetchImpl, requests } = server({
      groups: [group()],
      members: [member(bob, 'owner'), member(me)],
      onWrite: () => new Response(null, { status: 204 }),
    })

    await runCommand(ctx, ENV, fetchImpl, friends)

    expect(shown[3]).toMatchObject({
      kind: 'confirm',
      title: 'Leave Alpha team?',
      danger: true,
    })
    expect(writes(requests)).toEqual(['DELETE /api/groups/g_1/members/u_alice'])
    expect(messages(toasts)).toEqual(['You left Alpha team.'])
  })

  test('the owner removes someone else after a confirmation', async () => {
    const { ctx, shown, toasts } = fakeContext([
      'Groups',
      'Alpha team',
      'Bob',
      true,
    ])
    const { fetchImpl, requests } = server({
      groups: [group({ my_role: 'owner' })],
      members: [member(me, 'owner'), member(bob)],
      onWrite: () => new Response(null, { status: 204 }),
    })

    await runCommand(ctx, ENV, fetchImpl, friends)

    expect(shown[3]).toMatchObject({
      kind: 'confirm',
      title: 'Remove Bob?',
      danger: true,
    })
    expect(writes(requests)).toEqual(['DELETE /api/groups/g_1/members/u_bob'])
    expect(messages(toasts)).toEqual(['Removed Bob.'])
  })

  test('declining the leave confirmation sends nothing', async () => {
    const { ctx } = fakeContext(['Groups', 'Alpha team', 'Alice', false])
    const { fetchImpl, requests } = server({
      groups: [group()],
      members: [member(me)],
    })

    await runCommand(ctx, ENV, fetchImpl, friends)

    expect(writes(requests)).toEqual([])
  })

  test.each([
    ['the owner picking themselves', 'owner', 'Alice', member(me, 'owner')],
    ['a member picking someone else', 'member', 'Bob', member(bob)],
    ['an admin picking another admin', 'admin', 'Bob', member(bob, 'admin')],
  ] as const)('no action for %s', async (_case, role, picked, other) => {
    const { ctx, shown, toasts } = fakeContext(['Groups', 'Alpha team', picked])
    const { fetchImpl, requests } = server({
      groups: [group({ my_role: role })],
      members: [member(me, role), other],
    })

    await runCommand(ctx, ENV, fetchImpl, friends)

    expect(shown).toHaveLength(3)
    expect(writes(requests)).toEqual([])
    expect(toasts).toEqual([])
  })

  test('Add a member offers only friends not yet in the group', async () => {
    const { ctx, shown, toasts } = fakeContext([
      'Groups',
      'Alpha team',
      'Add a member',
      'Carol',
    ])
    const { fetchImpl, requests } = server({
      groups: [group({ my_role: 'owner' })],
      members: [member(me, 'owner'), member(bob)],
      friendList: [bob, carol],
      onWrite: () => Response.json(member(carol), { status: 201 }),
    })

    await runCommand(ctx, ENV, fetchImpl, friends)

    expect(shown[2]?.options?.[0]?.title).toBe('Add a member')
    expect(shown[3]?.options?.map((option) => option.title)).toEqual(['Carol'])
    expect(writes(requests)).toEqual(['POST /api/groups/g_1/members'])
    expect(await bodies(requests)).toEqual([{ user_id: 'u_carol' }])
    expect(messages(toasts)).toEqual(['Added Carol.'])
  })

  test('Add a member checks every page of members and friends', async () => {
    const { ctx, shown } = fakeContext([
      'Groups',
      'Alpha team',
      'Add a member',
      undefined,
    ])
    const { fetchImpl } = server({
      groups: [group({ my_role: 'owner' })],
      members: [member(me, 'owner'), member(bob)],
      friendList: [bob, carol],
      paged: true,
    })

    await runCommand(ctx, ENV, fetchImpl, friends)

    expect(shown[2]?.options?.map((option) => option.title)).toEqual([
      'Add a member',
      'Alice',
      'Bob',
    ])
    expect(shown[3]?.title).toBe('Add to Alpha team')
    expect(shown[3]?.options?.map((option) => option.title)).toEqual(['Carol'])
  })

  test('a plain member is not offered Add a member', async () => {
    const { ctx, shown } = fakeContext(['Groups', 'Alpha team', undefined])
    const { fetchImpl } = server({
      groups: [group()],
      members: [member(me)],
    })

    await runCommand(ctx, ENV, fetchImpl, friends)

    expect(shown[2]?.options?.map((option) => option.title)).toEqual(['Alice'])
  })

  test.each([
    [409, 'Carol is already a member.'],
    [404, "Carol is no longer your friend, so you can't add them."],
  ])('Add a member refused with HTTP %i says why', async (status, message) => {
    const { ctx, toasts } = fakeContext([
      'Groups',
      'Alpha team',
      'Add a member',
      'Carol',
    ])
    const { fetchImpl } = server({
      groups: [group({ my_role: 'admin' })],
      members: [member(me, 'admin')],
      friendList: [carol],
      onWrite: () =>
        Response.json(
          { error: { code: 'conflict', message: 'no' } },
          { status }
        ),
    })

    await runCommand(ctx, ENV, fetchImpl, friends)

    expect(messages(toasts)).toEqual([message])
  })

  test('Add a member with every friend already in the group says so', async () => {
    const { ctx, shown, toasts } = fakeContext([
      'Groups',
      'Alpha team',
      'Add a member',
    ])
    const { fetchImpl } = server({
      groups: [group({ my_role: 'owner' })],
      members: [member(me, 'owner'), member(bob)],
      friendList: [bob],
    })

    await runCommand(ctx, ENV, fetchImpl, friends)

    expect(shown).toHaveLength(3)
    expect(messages(toasts)).toEqual(['No friends left to add.'])
  })

  test.each([
    ['with', 'For the weekend', { description: 'For the weekend' }],
    ['without', '  ', {}],
  ])('Create a group %s a description', async (_case, typed, description) => {
    const { ctx, toasts } = fakeContext([
      'Groups',
      'Create a group',
      ' Beta crew ',
      typed,
    ])
    const { fetchImpl, requests } = server({
      onWrite: () =>
        Response.json(group({ name: 'Beta crew', my_role: 'owner' }), {
          status: 201,
        }),
    })

    await runCommand(ctx, ENV, fetchImpl, friends)

    expect(writes(requests)).toEqual(['POST /api/groups'])
    expect(await bodies(requests)).toEqual([
      { name: 'Beta crew', ...description },
    ])
    expect(messages(toasts)).toEqual([
      'Created Beta crew. Add friends to it from /friends → Groups.',
    ])
  })

  test.each([
    ['  ', 'Name is required.'],
    ['x'.repeat(65), 'Name must be 64 characters or fewer.'],
  ])('Create a group refuses the name %p', async (typed, message) => {
    const { ctx, toasts } = fakeContext(['Groups', 'Create a group', typed])
    const { fetchImpl, requests } = server()

    await runCommand(ctx, ENV, fetchImpl, friends)

    expect(writes(requests)).toEqual([])
    expect(messages(toasts)).toEqual([message])
  })

  test('cancelling the description creates nothing', async () => {
    const { ctx } = fakeContext([
      'Groups',
      'Create a group',
      'Beta crew',
      undefined,
    ])
    const { fetchImpl, requests } = server()

    await runCommand(ctx, ENV, fetchImpl, friends)

    expect(writes(requests)).toEqual([])
  })
})
