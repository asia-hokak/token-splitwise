import type { components } from '@token-splitwise/sdk'
import { afterEach, describe, expect, test } from 'bun:test'
import { mkdirSync, writeFileSync } from 'node:fs'
import { dirname } from 'node:path'
import { MAX_PROMPT_LENGTH } from './constants'
import {
  FlowRefused,
  type FlowReply,
  type FlowToast,
  MAX_FLOWS,
  createFlows,
} from './gui-flows'
import {
  KEY,
  SESSION,
  ENV as SESSION_ENV,
  onePerPage,
  posts,
  removeDataHomes,
  stubFetch,
  tempDataHome,
  waitFor,
} from './test-support'

type FriendRequest = components['schemas']['FriendRequest']

const ENV = { ...SESSION_ENV, TOKEN_SPLITWISE_API_KEY: KEY }
const SINCE = '2026-12-01T00:00:00Z'
const me = { id: 'u_alice', handle: 'alice', display_name: 'Alice' }
const bob = { id: 'u_bob', handle: 'bob', display_name: 'Bob' }
const carol = { id: 'u_carol', handle: 'carol', display_name: 'Carol' }
const fromCarol: FriendRequest = {
  id: 'fr_1',
  from: carol,
  to: me,
  status: 'pending',
  created_at: SINCE,
}
const toBob: FriendRequest = { ...fromCarol, id: 'fr_2', from: me, to: bob }
const MENU = ['Friend requests', 'Add a friend', 'Friends', 'Groups']
const FRIENDS = 2
const ADD = 1

const page = (items: unknown[]) => Response.json({ items, next_cursor: null })
const TOO_MANY: FlowToast = {
  title: 'Token Splitwise',
  message:
    'Too many Token Splitwise dialogs are open. Close one and try again.',
  variant: 'warning',
}

function hold() {
  let release: () => void = () => {}
  const held = new Promise<void>((resolve) => (release = resolve))
  return { held, release }
}

// Fails on the request's abort, as fetch does.
const heldUnlessAborted = (held: Promise<void>, request: Request) =>
  Promise.race([
    held,
    new Promise((_, reject) =>
      request.signal.addEventListener('abort', () =>
        reject(request.signal.reason)
      )
    ),
  ])

// Holds the accept until released; `honourAbort` fails it on abort.
function slowAccept(honourAbort: boolean) {
  const { held, release } = hold()
  const { fetchImpl, requests } = stubFetch(async (request) => {
    const url = new URL(request.url)
    if (url.pathname !== '/api/friend-requests/fr_1/accept')
      return page(
        url.searchParams.get('direction') === 'outgoing' ? [toBob] : [fromCarol]
      )
    await (honourAbort ? heldUnlessAborted(held, request) : held)
    return Response.json(fromCarol)
  })
  return { fetchImpl, requests, release }
}

const pendingFor = <Value>(reply: Promise<Value>) =>
  Promise.race([reply, Bun.sleep(50).then(() => 'still waiting')])

// Confirms removing Bob, holds the DELETE, and lets the window go away while it is in flight.
async function removeBobAsWindowGoes(removed: () => Response) {
  const { held, release } = hold()
  const { fetchImpl, requests } = server((route, request) =>
    route === 'DELETE /api/friends/u_bob'
      ? heldUnlessAborted(held, request).then(removed)
      : undefined
  )
  const late: FlowToast[] = []
  const { flows, start, answer } = flowsFor(fetchImpl, ENV, {
    onLateToast: (toast) => void late.push(toast),
  })
  const menu = step(await start('friends'))
  const list = step(await answer(menu.flow, menu.seq, FRIENDS))
  const confirm = step(await answer(list.flow, list.seq, 0))
  const gone = new AbortController()

  const removing = flows.answer(
    { flow: confirm.flow, seq: confirm.seq, answer: true },
    gone.signal
  )
  const isRemove = (request: Request) => request.method === 'DELETE'
  await waitFor(() => requests.some(isRemove))
  gone.abort()
  expect(await pendingFor(removing)).toEqual({ done: true, toasts: [] })

  return { remove: requests.find(isRemove), late, release }
}

function server(
  respond: (
    route: string,
    request: Request
  ) => Response | undefined | Promise<Response> = () => undefined
) {
  return stubFetch(async (request) => {
    const url = new URL(request.url)
    const route = `${request.method} ${url.pathname}`
    const answer = await respond(route, request)
    if (answer !== undefined) return answer
    if (route === 'GET /api/friend-requests')
      return page(
        url.searchParams.get('direction') === 'outgoing' ? [toBob] : [fromCarol]
      )
    if (route === 'GET /api/friends')
      return page([
        { user: bob, since: SINCE, net: { amount: '0', currency: 'USD' } },
      ])
    return Response.json({ error: { code: 'not_found' } }, { status: 404 })
  })
}

const opened: ReturnType<typeof createFlows>[] = []

function flowsFor(
  fetchImpl: typeof fetch,
  env: Record<string, string> = ENV,
  limits: Parameters<typeof createFlows>[3] = {}
) {
  const flows = createFlows({}, env, fetchImpl, limits)
  opened.push(flows)
  const replies: FlowReply[] = []
  const record = async (reply: Promise<FlowReply>) => {
    const answered = await reply
    replies.push(answered)
    return answered
  }
  return {
    flows,
    replies,
    start: (command: string) => record(flows.start({ command })),
    answer: (flow: string, seq: number, answer: unknown) =>
      record(flows.answer({ flow, seq, answer })),
  }
}

function step(reply: FlowReply) {
  if ('done' in reply) throw new Error(`flow ended: ${JSON.stringify(reply)}`)
  return reply
}

afterEach(() => {
  opened.splice(0).forEach((flows) => flows.close())
  removeDataHomes()
})

describe('GUI flows: friends through the step protocol', () => {
  test('the first reply is the menu as titles, and an index picks a row', async () => {
    const { fetchImpl } = server()
    const { start, answer } = flowsFor(fetchImpl)

    const first = step(await start('friends'))
    expect(first.flow).toMatch(
      /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/
    )
    expect(first.seq).toBe(1)
    expect(first.toasts).toEqual([])
    expect(first.step).toEqual({
      kind: 'select',
      title: 'Friends · 1 incoming request',
      options: [
        { title: 'Friend requests', description: '1 waiting for you' },
        { title: 'Add a friend', description: 'Send a request by handle' },
        { title: 'Friends', description: 'See or remove a friend' },
        { title: 'Groups', description: 'Members and new groups' },
      ],
    })

    const second = step(await answer(first.flow, first.seq, FRIENDS))
    expect(second.flow).toBe(first.flow)
    expect(second.seq).toBe(2)
    expect(second.step).toMatchObject({
      kind: 'select',
      title: 'Friends · pick one to remove',
      placeholder: 'Search friends',
      options: [{ title: 'Bob', description: '@bob' }],
    })
  })

  test('a footer folds into the description and a category becomes the group', async () => {
    const { fetchImpl } = server()
    const { start, answer } = flowsFor(fetchImpl)

    const first = step(await start('friends'))
    const requests = step(await answer(first.flow, first.seq, 0))

    expect(requests.step).toEqual({
      kind: 'select',
      title: 'Friend requests',
      options: [
        {
          title: 'Carol',
          description: '@carol · accept or decline · 2026-12-01 00:00 UTC',
          group: 'Incoming',
        },
        {
          title: 'Bob',
          description: '@bob · waiting for a reply · 2026-12-01 00:00 UTC',
          group: 'Sent',
        },
      ],
    })
  })

  test('a whole run sends its writes, ends with the success toast, and no reply holds a secret', async () => {
    const { fetchImpl, requests } = server((route) =>
      route === 'POST /api/friend-requests/fr_1/accept'
        ? Response.json(fromCarol)
        : undefined
    )
    const { start, answer, replies } = flowsFor(fetchImpl)

    const menu = step(await start('friends'))
    const list = step(await answer(menu.flow, menu.seq, 0))
    const decision = step(await answer(list.flow, list.seq, 0))
    expect(decision.step).toEqual({
      kind: 'select',
      title: 'Carol (@carol) wants to be your friend',
      options: [{ title: 'Accept' }, { title: 'Decline' }],
    })
    const done = await answer(decision.flow, decision.seq, 0)

    expect(done).toEqual({
      done: true,
      toasts: [
        {
          title: 'Friend requests',
          message: 'You and Carol are now friends.',
          variant: 'success',
        },
      ],
    })
    expect(
      requests
        .filter((request) => request.method === 'POST')
        .map((request) => new URL(request.url).pathname)
    ).toEqual(['/api/friend-requests/fr_1/accept'])
    expect(requests[0]?.headers.get('authorization')).toBe(`Bearer ${SESSION}`)
    const sent = JSON.stringify(replies)
    expect(sent).not.toContain(SESSION)
    expect(sent).not.toContain(KEY)
    expect(sent).not.toContain('fr_1')
  })

  test('a select answer of null cancels the menu and ends the flow', async () => {
    const { fetchImpl, requests } = server()
    const { start, answer } = flowsFor(fetchImpl)

    const menu = step(await start('friends'))

    expect(await answer(menu.flow, menu.seq, null)).toEqual({
      done: true,
      toasts: [],
    })
    expect(requests).toHaveLength(1)
  })
})

describe('GUI flows: a destructive confirm says so', () => {
  test('removing a friend is a danger confirm', async () => {
    const { fetchImpl } = server()
    const { start, answer } = flowsFor(fetchImpl)

    const menu = step(await start('friends'))
    const list = step(await answer(menu.flow, menu.seq, FRIENDS))
    const confirm = step(await answer(list.flow, list.seq, 0))

    expect(confirm.step).toEqual({
      kind: 'confirm',
      title: 'Remove Bob?',
      message:
        'This revokes direct shares between you and @bob in both directions. Your balance with them stays.',
      confirm: 'Remove friend',
      danger: true,
    })
  })

  test('declining a friend request is a danger confirm', async () => {
    const { fetchImpl } = server()
    const { start, answer } = flowsFor(fetchImpl)

    const menu = step(await start('friends'))
    const list = step(await answer(menu.flow, menu.seq, 0))
    const decision = step(await answer(list.flow, list.seq, 0))
    const confirm = step(await answer(decision.flow, decision.seq, 1))

    expect(confirm.step).toEqual({
      kind: 'confirm',
      title: "Decline Carol's friend request?",
      message: '@carol is not notified and can send you a new request later.',
      confirm: 'Decline request',
      danger: true,
    })
  })

  test('declining a request for access is a danger confirm', async () => {
    const request = {
      id: 'r-1',
      provider_id: 'p-1',
      requester: bob,
      owner: me,
      status: 'pending',
      terms: { models: ['m-1'], ends_at: '2026-12-31T00:00:00Z' },
      created_at: SINCE,
    }
    const { fetchImpl } = server((route) =>
      route === 'GET /api/share-requests'
        ? page([request])
        : route === 'GET /api/providers' || route === 'GET /api/shares'
          ? page([])
          : undefined
    )
    const { start, answer } = flowsFor(fetchImpl)

    const menu = step(await start('lend'))
    const list = step(await answer(menu.flow, menu.seq, 2))
    const decision = step(await answer(list.flow, list.seq, 0))
    const confirm = step(await answer(decision.flow, decision.seq, 2))

    expect(confirm.step).toEqual({
      kind: 'confirm',
      title: "Decline Bob's request?",
      message: 'Bob is notified and gets no share of p-1. They can ask again.',
      confirm: 'Decline request',
      danger: true,
    })
  })

  test('rejecting a payment is a danger confirm', async () => {
    const settlement = {
      id: 'st_1',
      from: bob,
      to: me,
      amount: { amount: '1.25', currency: 'USD' },
      status: 'pending',
      created_at: SINCE,
    }
    const { fetchImpl } = server((route) =>
      route === 'GET /api/me'
        ? Response.json(me)
        : route === 'GET /api/settlements'
          ? page([settlement])
          : route === 'GET /api/groups'
            ? page([])
            : undefined
    )
    const { start, answer } = flowsFor(fetchImpl)

    const menu = step(await start('splitwise'))
    const list = step(await answer(menu.flow, menu.seq, 4))
    const decision = step(await answer(list.flow, list.seq, 0))
    const confirm = step(await answer(decision.flow, decision.seq, 1))

    expect(confirm.step).toEqual({
      kind: 'confirm',
      title: "Reject Bob's payment of $1.25?",
      message:
        'Balances stay as they are and Bob is notified. This cannot be undone.',
      confirm: 'Reject payment',
      danger: true,
    })
  })

  test('recording a payment is not', async () => {
    const { fetchImpl } = server((route) =>
      route === 'GET /api/balances'
        ? Response.json({
            entries: [
              {
                counterparty: {
                  type: 'user',
                  id: carol.id,
                  display_name: 'Carol',
                },
                net: { amount: '-1', currency: 'USD' },
              },
            ],
          })
        : undefined
    )
    const { start, answer } = flowsFor(fetchImpl)

    const menu = step(await start('splitwise'))
    const owed = step(await answer(menu.flow, menu.seq, 3))
    const amount = step(await answer(owed.flow, owed.seq, 0))
    const confirm = step(await answer(amount.flow, amount.seq, '1'))

    expect(confirm.step).toMatchObject({
      kind: 'confirm',
      title: 'Settle up',
      confirm: 'Record payment',
    })
    expect(confirm.step).not.toHaveProperty('danger')
  })
})

describe('GUI flows: answers are checked', () => {
  test('a wrong seq, a wrong type or an index out of range is refused and the step stays', async () => {
    const { fetchImpl, requests } = server()
    const { flows, start, answer } = flowsFor(fetchImpl)
    const menu = step(await start('friends'))
    const bad: [number, unknown][] = [
      [menu.seq + 1, FRIENDS],
      [menu.seq - 1, FRIENDS],
      [menu.seq, true],
      [menu.seq, 'Friends'],
      [menu.seq, MENU.length],
      [menu.seq, -1],
      [menu.seq, 1.5],
      [menu.seq, { index: 0 }],
    ]

    for (const [seq, value] of bad)
      await expect(
        flows.answer({ flow: menu.flow, seq, answer: value })
      ).rejects.toThrow(FlowRefused)

    expect(requests).toHaveLength(1)
    const next = step(await answer(menu.flow, menu.seq, FRIENDS))
    expect(next.seq).toBe(menu.seq + 1)
  })

  test('a prompt over the length limit or not a string is refused; blank is allowed', async () => {
    const { fetchImpl, requests } = server()
    const { flows, start, answer } = flowsFor(fetchImpl)
    const menu = step(await start('friends'))
    const prompt = step(await answer(menu.flow, menu.seq, ADD))
    expect(prompt.step).toEqual({
      kind: 'prompt',
      title: 'Add a friend',
      description: 'Their handle. They are notified and accept or decline.',
      placeholder: 'ana_b',
    })

    for (const value of ['b'.repeat(MAX_PROMPT_LENGTH + 1), 7, false])
      await expect(
        flows.answer({ flow: prompt.flow, seq: prompt.seq, answer: value })
      ).rejects.toThrow(FlowRefused)
    expect(requests).toHaveLength(1)

    const again = step(await answer(prompt.flow, prompt.seq, ''))
    expect(again.step).toMatchObject({
      kind: 'prompt',
      description:
        'Handle is 3 to 32 lowercase letters, digits or underscores.',
      value: '',
    })
    expect(requests).toHaveLength(1)
  })

  test('a prompt answer is counted in code points, as the RPC schema counts it', async () => {
    const { flows, start, answer } = flowsFor(server().fetchImpl)
    const menu = step(await start('friends'))
    const prompt = step(await answer(menu.flow, menu.seq, ADD))
    const tooLong = '😀'.repeat(MAX_PROMPT_LENGTH + 1)

    const refused = await flows
      .answer({ flow: prompt.flow, seq: prompt.seq, answer: tooLong })
      .catch((error: unknown) => error)
    expect(refused).toBeInstanceOf(FlowRefused)
    expect((refused as Error).message).not.toContain('😀')

    const again = step(
      await answer(prompt.flow, prompt.seq, '😀'.repeat(MAX_PROMPT_LENGTH))
    )
    expect(again.step).toMatchObject({
      kind: 'prompt',
      description:
        'Handle is 3 to 32 lowercase letters, digits or underscores.',
    })
  })

  test('the same seq answered twice advances once', async () => {
    const { fetchImpl } = server()
    const { flows, start } = flowsFor(fetchImpl)
    const menu = step(await start('friends'))

    const first = flows.answer({
      flow: menu.flow,
      seq: menu.seq,
      answer: FRIENDS,
    })
    const second = flows.answer({ flow: menu.flow, seq: menu.seq, answer: ADD })

    await expect(second).rejects.toThrow(FlowRefused)
    expect(step(await first).step).toMatchObject({
      title: 'Friends · pick one to remove',
    })
  })

  test('an unknown command is refused', async () => {
    const { flows } = flowsFor(server().fetchImpl)

    await expect(flows.start({ command: 'settings' })).rejects.toThrow(
      FlowRefused
    )
    await expect(flows.start({ command: 'toString' })).rejects.toThrow(
      FlowRefused
    )
  })
})

describe('GUI flows: lifetime', () => {
  test('cancel ends the flow: no further requests, and a later answer finds it gone', async () => {
    const { fetchImpl, requests } = server()
    const { flows, start, answer } = flowsFor(fetchImpl)
    const menu = step(await start('friends'))
    const prompt = step(await answer(menu.flow, menu.seq, ADD))

    expect(await flows.cancel({ flow: prompt.flow })).toEqual({})
    await Bun.sleep(5)

    expect(await answer(prompt.flow, prompt.seq, 'bob')).toEqual({
      done: true,
      toasts: [
        {
          title: 'Token Splitwise',
          message:
            'That Token Splitwise dialog was closed or timed out. Run the command again.',
          variant: 'warning',
        },
      ],
    })
    expect(requests).toHaveLength(1)
  })

  test('cancel while a step is loading ends that call with done and fetches no further page', async () => {
    let release: () => void = () => {}
    const held = new Promise<void>((resolve) => (release = resolve))
    const { fetchImpl, requests } = stubFetch(async (request) => {
      const url = new URL(request.url)
      if (url.searchParams.get('direction') !== 'outgoing') return page([])
      await held
      return onePerPage(request, [toBob, toBob])
    })
    const { flows, start } = flowsFor(fetchImpl)
    const menu = step(await start('friends'))

    const loading = flows.answer({ flow: menu.flow, seq: menu.seq, answer: 0 })
    await Bun.sleep(5)
    await flows.cancel({ flow: menu.flow })
    expect(await loading).toEqual({ done: true, toasts: [] })
    release()
    await Bun.sleep(5)

    expect(requests.map((request) => new URL(request.url).search)).toEqual([
      '?direction=incoming&limit=100',
      '?direction=outgoing&limit=100',
    ])
  })

  test('an idle flow expires and makes no further calls', async () => {
    const { fetchImpl, requests } = server()
    const { start, answer } = flowsFor(fetchImpl, ENV, { idleMs: 20 })
    const menu = step(await start('friends'))

    await Bun.sleep(60)

    const late = await answer(menu.flow, menu.seq, FRIENDS)
    expect('done' in late && late.toasts[0]?.message).toBe(
      'That Token Splitwise dialog was closed or timed out. Run the command again.'
    )
    expect(requests).toHaveLength(1)
  })

  test(`at most ${MAX_FLOWS} flows live at once; the next is refused until one ends`, async () => {
    const { fetchImpl, requests } = server()
    const { flows, start } = flowsFor(fetchImpl)
    const live = []
    for (let i = 0; i < MAX_FLOWS; i++) live.push(step(await start('friends')))

    expect(await start('friends')).toEqual({ done: true, toasts: [TOO_MANY] })
    expect(requests).toHaveLength(MAX_FLOWS)

    await flows.cancel({ flow: live[0]?.flow })
    step(await start('friends'))
  })

  test(`the cap of ${MAX_FLOWS} is shared by every set of flows in the process`, async () => {
    const { fetchImpl } = server()
    const one = flowsFor(fetchImpl)
    const other = flowsFor(fetchImpl)
    const first = step(await one.start('friends'))
    for (let i = 1; i < MAX_FLOWS; i++) step(await other.start('friends'))

    expect(await one.start('friends')).toEqual({
      done: true,
      toasts: [TOO_MANY],
    })
    expect(await other.start('friends')).toEqual({
      done: true,
      toasts: [TOO_MANY],
    })

    await one.flows.cancel({ flow: first.flow })
    step(await other.start('friends'))
  })

  test('a window that goes away while an answer loads ends the flow and frees its slot', async () => {
    const { held, release } = hold()
    const { fetchImpl } = stubFetch(async (request) => {
      if (new URL(request.url).pathname === '/api/friends') await held
      return page([])
    })
    const { flows, start } = flowsFor(fetchImpl)
    const live = []
    for (let i = 0; i < MAX_FLOWS; i++) live.push(step(await start('friends')))
    const menu = live[0]
    const gone = new AbortController()

    const loading = flows.answer(
      { flow: menu?.flow, seq: menu?.seq, answer: FRIENDS },
      gone.signal
    )
    await Bun.sleep(5)
    gone.abort()

    expect(await pendingFor(loading)).toEqual({ done: true, toasts: [] })
    step(await start('friends'))
    release()
  })

  test('a window that goes away while a flow starts ends it', async () => {
    const { held, release } = hold()
    const { fetchImpl, requests } = stubFetch(async () => {
      await held
      return page([])
    })
    const { flows } = flowsFor(fetchImpl)
    const gone = new AbortController()

    const starting = flows.start({ command: 'friends' }, gone.signal)
    await Bun.sleep(5)
    gone.abort()

    expect(await pendingFor(starting)).toEqual({ done: true, toasts: [] })
    expect(requests[0]?.signal.aborted).toBe(true)
    release()
  })

  test('cancel lets a write in flight finish: nothing more is sent and its result reaches the feed', async () => {
    const { fetchImpl, requests, release } = slowAccept(true)
    const late: FlowToast[] = []
    const { flows, start, answer } = flowsFor(fetchImpl, ENV, {
      onLateToast: (toast) => void late.push(toast),
    })
    const menu = step(await start('friends'))
    const list = step(await answer(menu.flow, menu.seq, 0))
    const decision = step(await answer(list.flow, list.seq, 0))

    const accepting = flows.answer({
      flow: decision.flow,
      seq: decision.seq,
      answer: 0,
    })
    await waitFor(() => posts(requests).length === 1)
    const sent = requests.length
    await flows.cancel({ flow: decision.flow })

    expect(await accepting).toEqual({ done: true, toasts: [] })
    expect(posts(requests)[0]?.signal.aborted).toBe(false)
    release()
    await waitFor(() => late.length > 0)
    expect(requests).toHaveLength(sent)
    expect(late).toEqual([
      {
        title: 'Friend requests',
        message: 'You and Carol are now friends.',
        variant: 'success',
      },
    ])
  })

  test('a window that goes away while a read loads aborts it and shows nothing', async () => {
    const { held, release } = hold()
    const { fetchImpl, requests } = server((route, request) =>
      route === 'GET /api/friends'
        ? heldUnlessAborted(held, request).then(() => page([]))
        : undefined
    )
    const late: FlowToast[] = []
    const { flows, start } = flowsFor(fetchImpl, ENV, {
      onLateToast: (toast) => void late.push(toast),
    })
    const menu = step(await start('friends'))
    const gone = new AbortController()

    const loading = flows.answer(
      { flow: menu.flow, seq: menu.seq, answer: FRIENDS },
      gone.signal
    )
    await waitFor(() => requests.length === 2)
    gone.abort()

    expect(await pendingFor(loading)).toEqual({ done: true, toasts: [] })
    expect(requests[1]?.signal.aborted).toBe(true)
    release()
    await Bun.sleep(5)
    expect(late).toEqual([])
  })

  test('a confirmed remove in flight when the window goes away finishes and shows its result through the feed', async () => {
    const { remove, late, release } = await removeBobAsWindowGoes(
      () => new Response(null, { status: 204 })
    )

    expect(remove?.signal.aborted).toBe(false)
    release()
    await waitFor(() => late.length > 0)
    expect(late).toEqual([
      { title: 'Friends', message: 'Removed Bob.', variant: 'success' },
    ])
  })

  test('a confirmed remove the server refuses after the window went away shows its error through the feed', async () => {
    const { remove, late, release } = await removeBobAsWindowGoes(() =>
      Response.json(
        {
          error: { code: 'conflict', message: 'Bob changed in the meantime.' },
        },
        { status: 409 }
      )
    )

    expect(remove?.signal.aborted).toBe(false)
    release()
    await waitFor(() => late.length > 0)
    expect(late).toEqual([
      {
        title: 'Token Splitwise',
        message: 'Bob changed in the meantime.',
        variant: 'error',
      },
    ])
  })

  test('a confirmed remove that loses the server after the window went away shows that through the feed', async () => {
    const { late, release } = await removeBobAsWindowGoes(() => {
      throw new TypeError('connection reset')
    })

    release()
    await waitFor(() => late.length > 0)
    expect(late).toEqual([
      {
        title: 'Token Splitwise',
        message:
          'Could not reach the Token Splitwise server at https://splitwise.test.',
        variant: 'error',
      },
    ])
  })

  test('a write whose answer arrives after cancel shows its result through the feed', async () => {
    const { fetchImpl, requests, release } = slowAccept(false)
    const late: FlowToast[] = []
    const { flows, start, answer } = flowsFor(fetchImpl, ENV, {
      onLateToast: (toast) => void late.push(toast),
    })
    const menu = step(await start('friends'))
    const list = step(await answer(menu.flow, menu.seq, 0))
    const decision = step(await answer(list.flow, list.seq, 0))

    const accepting = flows.answer({
      flow: decision.flow,
      seq: decision.seq,
      answer: 0,
    })
    await waitFor(() => posts(requests).length === 1)
    await flows.cancel({ flow: decision.flow })
    expect(await accepting).toEqual({ done: true, toasts: [] })
    release()

    await waitFor(() => late.length > 0)
    expect(late).toEqual([
      {
        title: 'Friend requests',
        message: 'You and Carol are now friends.',
        variant: 'success',
      },
    ])
  })

  test('start after close makes no flow and sends nothing', async () => {
    const { fetchImpl, requests } = server()
    const { flows, start } = flowsFor(fetchImpl)

    flows.close()

    expect(await start('friends')).toEqual({
      done: true,
      toasts: [
        {
          title: 'Token Splitwise',
          message: 'Token Splitwise stopped. Run the command again.',
          variant: 'warning',
        },
      ],
    })
    expect(requests).toHaveLength(0)
  })

  test('close cancels every live flow', async () => {
    const { fetchImpl, requests } = server()
    const { flows, start, answer } = flowsFor(fetchImpl)
    const menu = step(await start('friends'))

    flows.close()

    const late = await answer(menu.flow, menu.seq, FRIENDS)
    expect('done' in late).toBe(true)
    expect(requests).toHaveLength(1)
  })
})

describe('GUI flows: toasts and errors', () => {
  test('a toast raised before a step arrives with that step, once', async () => {
    const { env, path } = tempDataHome()
    mkdirSync(dirname(path), { recursive: true, mode: 0o700 })
    writeFileSync(path, 'not json', { mode: 0o600 })
    const { fetchImpl } = server()
    const { start, answer } = flowsFor(fetchImpl, { ...ENV, ...env })

    const menu = step(await start('friends'))
    expect(menu.toasts).toEqual([
      {
        title: 'Token Splitwise',
        message: `Ignored the settings file ${path}: it is not valid JSON.`,
        variant: 'warning',
      },
    ])
    expect(menu.step).toMatchObject({ kind: 'select' })

    const next = step(await answer(menu.flow, menu.seq, FRIENDS))
    expect(next.toasts).toEqual([])
  })

  test('a server error mid-flow ends it with the TUI error toast and no server body', async () => {
    const { fetchImpl } = server((route) =>
      route === 'GET /api/friends'
        ? Response.json(
            { error: { code: 'internal', message: 'stack trace at db.go:42' } },
            { status: 500 }
          )
        : undefined
    )
    const { start, answer } = flowsFor(fetchImpl)
    const menu = step(await start('friends'))

    const done = await answer(menu.flow, menu.seq, FRIENDS)

    expect(done).toEqual({
      done: true,
      toasts: [
        {
          title: 'Token Splitwise',
          message:
            'The Token Splitwise server failed (HTTP 500). Try again later.',
          variant: 'error',
        },
      ],
    })
    expect(JSON.stringify(done)).not.toContain('db.go')
  })

  test('without a session the flow ends at once with a pointer to the TUI settings', async () => {
    const { fetchImpl, requests } = server()
    const { start } = flowsFor(fetchImpl, {
      TOKEN_SPLITWISE_URL: ENV.TOKEN_SPLITWISE_URL,
    })

    expect(await start('friends')).toEqual({
      done: true,
      toasts: [
        {
          title: 'Token Splitwise',
          message:
            'Token Splitwise has no session token yet. Set it up in the OpenCode TUI: /splitwise → Settings.',
          variant: 'warning',
        },
      ],
    })
    expect(requests).toHaveLength(0)
  })
})

describe('GUI flows: the other commands start', () => {
  test('borrow returns its provider list as the first step', async () => {
    const { fetchImpl } = stubFetch((request) => {
      if (new URL(request.url).pathname !== '/api/borrow') return page([])
      return page([
        {
          provider: {
            id: 'prov_1',
            kind: 'anthropic',
            display_name: 'Bob Anthropic',
            models: [{ id: 'claude-sonnet-4-5' }],
          },
          owner: bob,
          via: { type: 'user', id: 'u_bob' },
          usable: false,
        },
      ])
    })
    const { start } = flowsFor(fetchImpl)

    const first = step(await start('borrow'))

    expect(first.step).toMatchObject({
      kind: 'select',
      title: 'Shared with you',
      placeholder: 'Search providers',
    })
    expect(
      first.step.kind === 'select' && first.step.options.map((o) => o.title)
    ).toEqual(['Bob Anthropic'])
  })

  test("borrow lists each usable share of a provider as the server sends it, and How to use it names the picked share's models apart", async () => {
    const itemOf = (id: string, ends_at: string) => ({
      provider: {
        id: 'prov_1',
        kind: 'anthropic',
        display_name: 'Bob Anthropic',
        models: [{ id: 'claude-sonnet-4-5' }],
      },
      owner: bob,
      via: { type: 'user', id: 'u_bob' },
      usable: true,
      share: {
        id,
        provider: {
          id: 'prov_1',
          kind: 'anthropic',
          display_name: 'Bob Anthropic',
        },
        lender: bob,
        grantee: { type: 'user', id: 'u_alice' },
        status: 'active',
        approval_mode: 'auto',
        terms: { ends_at, models: ['claude-sonnet-4-5'] },
        spent: { amount: '0', currency: 'USD' },
        requests_used: 0,
        created_at: SINCE,
      },
    })
    const { fetchImpl, requests } = stubFetch((request) => {
      if (new URL(request.url).pathname !== '/api/borrow') return page([])
      return page([
        itemOf('sh_2', '2027-01-07T00:00:00Z'),
        itemOf('sh_1', '2026-12-31T00:00:00Z'),
      ])
    })
    const { start, answer } = flowsFor(fetchImpl)

    const first = step(await start('borrow'))
    expect(
      first.step.kind === 'select' &&
        first.step.options.map((o) => [o.title, o.description])
    ).toEqual([
      [
        'Bob Anthropic',
        'from Bob · no USD cap · until 2027-01-07 00:00 UTC · claude-sonnet-4-5 · ready, Ask',
      ],
      [
        'Bob Anthropic',
        'from Bob · no USD cap · until 2026-12-31 00:00 UTC · claude-sonnet-4-5 · ready, Ask',
      ],
    ])
    const menu = step(await answer(first.flow, first.seq, 1))
    const ready = step(await answer(menu.flow, menu.seq, 0))
    expect(
      ready.step.kind === 'alert' && ready.step.message.split('\n')[2]
    ).toBe(
      "  claude-sonnet-4-5 · bob's Bob Anthropic · until 2026-12-31 00:00 UTC"
    )
    expect(
      requests.map((request) => new URL(request.url).pathname)
    ).not.toContain('/v1/models')
  })

  test('splitwise returns its menu, and Settings points to the TUI', async () => {
    const { fetchImpl, requests } = server()
    const { start, answer } = flowsFor(fetchImpl)

    const menu = step(await start('splitwise'))
    expect(
      menu.step.kind === 'select' && menu.step.options.map((o) => o.title)
    ).toEqual([
      'Balances',
      'Expenses',
      'Activity',
      'Settle up',
      'Settlements',
      'Settings',
    ])

    expect(await answer(menu.flow, menu.seq, 5)).toEqual({
      done: true,
      toasts: [
        {
          title: 'Token Splitwise',
          message: 'Settings are in the OpenCode TUI: /splitwise → Settings.',
          variant: 'info',
        },
      ],
    })
    expect(requests).toHaveLength(0)
  })

  test('lend does not offer to share a provider from OpenCode, which needs the TUI', async () => {
    const { fetchImpl } = stubFetch(() => page([]))
    const { start } = flowsFor(fetchImpl)

    const menu = step(await start('lend'))
    expect(
      menu.step.kind === 'select' && menu.step.options.map((o) => o.title)
    ).toEqual(['Share a provider', 'Your shares', 'Requests for access'])
  })
})

describe('GUI flows: reloading the models', () => {
  test.each([
    ['borrow', 1],
    ['lend', 0],
  ])('opening %s reloads them %d times', async (command, expected) => {
    let reloads = 0
    const { fetchImpl } = stubFetch(() => page([]))
    const { start } = flowsFor(fetchImpl, ENV, {
      reloadModels: () => reloads++,
    })

    await start(command)

    expect(reloads).toBe(expected)
  })
})
