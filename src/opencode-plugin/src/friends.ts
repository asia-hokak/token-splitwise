import {
  type ApiClient,
  ApiError,
  type components,
  unwrap,
} from '@token-splitwise/sdk'
import { CommandError, failureMessage } from './errors'
import {
  PAGE_LIMIT,
  type Page,
  count,
  day,
  firstPage,
  info,
  label,
  listAll,
  plain,
  selectWide,
  success,
  userName,
} from './format'
import type { SelectOption, Ui } from './tui'

type FriendRequest = components['schemas']['FriendRequest']
type Group = components['schemas']['Group']
type GroupMember = components['schemas']['GroupMember']
type UserRef = components['schemas']['UserRef']

const HANDLE = /^[a-z0-9_]{3,32}$/
const MAX_GROUP_NAME = 64
const MAX_GROUP_DESCRIPTION = 500
const CREATE = {
  title: 'Create a group',
  value: 'create',
  description: 'You become its owner',
} as const
const ADD = {
  title: 'Add a member',
  value: 'add',
  description: 'One of your friends',
} as const

export async function friends(ui: Ui, client: ApiClient): Promise<void> {
  const incoming = await friendRequests(client, 'incoming')
  const waiting = incoming.items.length
  const choice = await ui.dialog.select({
    title:
      waiting > 0
        ? `Friends · ${count(waiting, 'incoming request')}`
        : 'Friends',
    options: [
      {
        title: 'Friend requests',
        value: 'requests' as const,
        description: `${waiting} waiting for you`,
      },
      {
        title: 'Add a friend',
        value: 'add' as const,
        description: 'Send a request by handle',
      },
      {
        title: 'Friends',
        value: 'friends' as const,
        description: 'See or remove a friend',
      },
      {
        title: 'Groups',
        value: 'groups' as const,
        description: 'Members and new groups',
      },
    ],
  })
  if (choice === 'requests') await answerRequest(ui, client, incoming)
  if (choice === 'add') await addFriend(ui, client)
  if (choice === 'friends') await removeFriend(ui, client)
  if (choice === 'groups') await showGroups(ui, client)
}

async function answerRequest(
  ui: Ui,
  client: ApiClient,
  incoming: Page<FriendRequest>
): Promise<void> {
  const outgoing = await friendRequests(client, 'outgoing')
  if (incoming.items.length === 0 && outgoing.items.length === 0) {
    info(ui, 'Friend requests', 'No friend requests. Add a friend by handle.')
    return
  }
  const request = (item: FriendRequest, isIncoming: boolean) => {
    const other = isIncoming ? item.from : item.to
    const state = isIncoming ? 'accept or decline' : 'waiting for a reply'
    return {
      title: userName(other),
      value: item,
      description: `@${plain(other.handle)} · ${state}`,
      footer: day(item.created_at),
      category: isIncoming ? 'Incoming' : 'Sent',
    }
  }
  const options = [
    ...incoming.items.map((item) => request(item, true)),
    ...outgoing.items.map((item) => request(item, false)),
  ]
  const picked = await selectWide(ui, {
    title: firstPage('Friend requests', {
      items: options,
      next_cursor: incoming.next_cursor ?? outgoing.next_cursor,
    }),
    options,
  })
  // The contract has no way to withdraw a sent request: only its recipient may answer it.
  if (picked === undefined || !incoming.items.includes(picked)) return
  const name = userName(picked.from)
  const decision = await ui.dialog.select({
    title: `${name} (@${plain(picked.from.handle)}) wants to be your friend`,
    options: [
      { title: 'Accept', value: 'accept' as const },
      { title: 'Decline', value: 'decline' as const },
    ],
  })
  if (decision === undefined) return
  if (decision === 'decline') {
    const confirmed = await ui.dialog.confirm({
      title: `Decline ${name}'s friend request?`,
      message: `@${plain(picked.from.handle)} is not notified and can send you a new request later.`,
      label: { confirm: 'Decline request' },
      danger: true,
    })
    if (confirmed !== true) return
  }
  await unwrap(
    client.POST('/friend-requests/{requestId}/{decision}', {
      params: { path: { requestId: picked.id, decision } },
    })
  )
  success(
    ui,
    'Friend requests',
    decision === 'accept'
      ? `You and ${name} are now friends.`
      : `Declined ${name}'s request.`
  )
}

async function addFriend(ui: Ui, client: ApiClient): Promise<void> {
  let typed: string | undefined
  let problem: string | undefined
  for (;;) {
    typed = await ui.dialog.prompt({
      title: 'Add a friend',
      description:
        problem ?? 'Their handle. They are notified and accept or decline.',
      placeholder: 'ana_b',
      ...(typed !== undefined && { value: typed }),
    })
    if (typed === undefined) return
    const handle = typed.trim().replace(/^@/, '')
    problem = await sendRequest(client, handle)
    if (problem === undefined) {
      success(ui, 'Add a friend', `Friend request sent to @${handle}.`)
      return
    }
  }
}

/** The reason to show on the prompt, or undefined once sent. */
async function sendRequest(
  client: ApiClient,
  handle: string
): Promise<string | undefined> {
  if (!HANDLE.test(handle))
    return 'Handle is 3 to 32 lowercase letters, digits or underscores.'
  try {
    await unwrap(client.POST('/friend-requests', { body: { handle } }))
    return undefined
  } catch (error) {
    if (!(error instanceof ApiError)) throw error
    if (error.status === 404) return `No user has the handle @${handle}.`
    if (error.status === 409)
      return `You're already friends with @${handle} or a request is pending.`
    if (error.status === 400) return failureMessage(error)
    throw error
  }
}

async function removeFriend(ui: Ui, client: ApiClient): Promise<void> {
  const page = await unwrap(
    client.GET('/friends', { params: { query: { limit: PAGE_LIMIT } } })
  )
  if (page.items.length === 0) {
    info(ui, 'Friends', 'No friends yet. Add one by handle.')
    return
  }
  const user = await selectWide(ui, {
    title: firstPage('Friends · pick one to remove', page),
    placeholder: 'Search friends',
    options: page.items.map((friend) => userOption(friend.user)),
  })
  if (user === undefined) return
  const name = userName(user)
  const confirmed = await ui.dialog.confirm({
    title: `Remove ${name}?`,
    message: `This revokes direct shares between you and @${plain(user.handle)} in both directions. Your balance with them stays.`,
    label: { confirm: 'Remove friend' },
    danger: true,
  })
  if (confirmed !== true) return
  const gone = await goneAlready(
    client.DELETE('/friends/{userId}', {
      params: { path: { userId: user.id } },
    })
  )
  success(
    ui,
    'Friends',
    gone ? `${name} was already removed.` : `Removed ${name}.`
  )
}

async function showGroups(ui: Ui, client: ApiClient): Promise<void> {
  const page = await unwrap(
    client.GET('/groups', { params: { query: { limit: PAGE_LIMIT } } })
  )
  const picked = await selectWide<Group | typeof CREATE.value>(ui, {
    title: firstPage('Groups', page),
    placeholder: 'Search groups',
    options: [
      CREATE,
      ...page.items.map((group) => ({
        title: label(group.name, group.id),
        value: group,
        description: `${count(group.member_count, 'member')} · ${plain(group.my_role)}`,
      })),
    ],
  })
  if (picked === CREATE.value) await createGroup(ui, client)
  else if (picked !== undefined) await showMembers(ui, client, picked)
}

async function createGroup(ui: Ui, client: ApiClient): Promise<void> {
  const typedName = await ui.dialog.prompt({
    title: 'Create a group',
    description: 'Its name. You become the owner and can add your friends.',
  })
  if (typedName === undefined) return
  const name = typedName.trim()
  if (name === '') throw new CommandError('Name is required.')
  if ([...name].length > MAX_GROUP_NAME)
    throw new CommandError(
      `Name must be ${MAX_GROUP_NAME} characters or fewer.`
    )
  const typedDescription = await ui.dialog.prompt({
    title: 'Description',
    description: 'Optional. Leave blank for none.',
  })
  if (typedDescription === undefined) return
  const description = typedDescription.trim()
  if ([...description].length > MAX_GROUP_DESCRIPTION)
    throw new CommandError(
      `Description must be ${MAX_GROUP_DESCRIPTION} characters or fewer.`
    )
  const group = await unwrap(
    client.POST('/groups', {
      body: { name, ...(description !== '' && { description }) },
    })
  )
  success(
    ui,
    'Groups',
    `Created ${label(group.name, name)}. Add friends to it from /friends → Groups.`
  )
}

async function showMembers(
  ui: Ui,
  client: ApiClient,
  group: Group
): Promise<void> {
  const [me, page] = await Promise.all([
    unwrap(client.GET('/me')),
    listAll((query) =>
      unwrap(
        client.GET('/groups/{groupId}/members', {
          params: { path: { groupId: group.id }, query },
        })
      )
    ),
  ])
  const name = label(group.name, group.id)
  const manages = group.my_role === 'owner' || group.my_role === 'admin'
  const picked = await selectWide<GroupMember | typeof ADD.value>(ui, {
    title: firstPage(name, page),
    placeholder: 'Search members',
    options: [
      ...(manages ? [ADD] : []),
      ...page.items.map((member) => ({
        title: userName(member.user),
        value: member,
        description: `@${plain(member.user.handle)} · ${plain(member.role)}`,
        footer: memberAction(group, member, me.id),
      })),
    ],
  })
  if (picked === undefined) return
  if (picked === ADD.value) return addMember(ui, client, group, page.items)
  const action = memberAction(group, picked, me.id)
  if (action === undefined) return
  const leaving = action === 'leave'
  const who = userName(picked.user)
  const confirmed = await ui.dialog.confirm({
    title: leaving ? `Leave ${name}?` : `Remove ${who}?`,
    message: leaving
      ? 'Your shares in this group are revoked. Your balances stay.'
      : `Shares @${plain(picked.user.handle)} made in ${name} are revoked. Their balances stay.`,
    label: { confirm: leaving ? 'Leave group' : 'Remove member' },
    danger: true,
  })
  if (confirmed !== true) return
  const gone = await goneAlready(
    client.DELETE('/groups/{groupId}/members/{userId}', {
      params: { path: { groupId: group.id, userId: picked.user.id } },
    })
  )
  const done = leaving
    ? gone
      ? `You're no longer in ${name}.`
      : `You left ${name}.`
    : gone
      ? `${who} was already removed.`
      : `Removed ${who}.`
  success(ui, name, done)
}

// The contract's rule: the owner cannot leave; the owner removes anyone, an admin only a member.
function memberAction(
  group: Group,
  member: GroupMember,
  myId: string
): 'leave' | 'remove' | undefined {
  if (member.user.id === myId)
    return group.my_role === 'owner' ? undefined : 'leave'
  if (
    group.my_role === 'owner' ||
    (group.my_role === 'admin' && member.role === 'member')
  )
    return 'remove'
  return undefined
}

async function addMember(
  ui: Ui,
  client: ApiClient,
  group: Group,
  members: readonly GroupMember[]
): Promise<void> {
  const name = label(group.name, group.id)
  const page = await listAll((query) =>
    unwrap(client.GET('/friends', { params: { query } }))
  )
  const inGroup = new Set(members.map((member) => member.user.id))
  const candidates = page.items
    .map((friend) => friend.user)
    .filter((user) => !inGroup.has(user.id))
  if (candidates.length === 0) {
    info(ui, name, 'No friends left to add.')
    return
  }
  const user = await selectWide(ui, {
    title: firstPage(`Add to ${name}`, { ...page, items: candidates }),
    placeholder: 'Search friends',
    options: candidates.map(userOption),
  })
  if (user === undefined) return
  const who = userName(user)
  await unwrap(
    client.POST('/groups/{groupId}/members', {
      params: { path: { groupId: group.id } },
      body: { user_id: user.id },
    })
  ).catch((error: unknown) => {
    if (error instanceof ApiError && error.status === 409)
      throw new CommandError(`${who} is already a member.`)
    if (error instanceof ApiError && error.status === 404)
      throw new CommandError(
        `${who} is no longer your friend, so you can't add them.`
      )
    throw error
  })
  success(ui, name, `Added ${who}.`)
}

function friendRequests(
  client: ApiClient,
  direction: 'incoming' | 'outgoing'
): Promise<Page<FriendRequest>> {
  return listAll((query) =>
    unwrap(
      client.GET('/friend-requests', {
        params: { query: { direction, ...query } },
      })
    )
  )
}

// A removal that finds nothing to remove already has the outcome asked for.
async function goneAlready(
  pending: Promise<{ error?: unknown; response: Response }>
): Promise<boolean> {
  try {
    await unwrap(pending)
    return false
  } catch (error) {
    if (error instanceof ApiError && error.status === 404) return true
    throw error
  }
}

function userOption(user: UserRef): SelectOption<UserRef> {
  return {
    title: userName(user),
    value: user,
    description: `@${plain(user.handle)}`,
  }
}
