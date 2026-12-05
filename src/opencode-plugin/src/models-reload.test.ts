import type { Notification } from '@token-splitwise/sdk'
import { expect, test } from 'bun:test'
import { reloadOnShareNews } from './models-reload'

const WAIT_MS = 20

const news = (kind: Notification['kind']): Notification => ({
  id: `n_${kind}`,
  kind,
  title: 'Title',
  created_at: '2026-12-05T10:15:30Z',
})

function harness() {
  let reloads = 0
  const watcher = reloadOnShareNews(() => reloads++, WAIT_MS)
  return { watcher, reloads: () => reloads }
}

test.each([
  'share_created',
  'share_changed',
  'share_expired',
  'share_limit_reached',
  'share_request_decided',
] as const)('%s reloads the models once', async (kind) => {
  const { watcher, reloads } = harness()

  watcher.notified([news(kind)])
  await Bun.sleep(WAIT_MS * 3)

  expect(reloads()).toBe(1)
})

test('a burst of 5 within the window becomes one reload', async () => {
  const { watcher, reloads } = harness()

  for (let i = 0; i < 5; i++) watcher.notified([news('share_changed')])
  await Bun.sleep(WAIT_MS * 3)

  expect(reloads()).toBe(1)
})

test('unrelated kinds, a summary and an empty burst reload nothing', async () => {
  const { watcher, reloads } = harness()

  watcher.notified([news('friend_request')])
  watcher.notified([news('share_limit_near')])
  watcher.notified([news('settlement_proposed')])
  watcher.notified(undefined)
  watcher.notified([])
  await Bun.sleep(WAIT_MS * 3)

  expect(reloads()).toBe(0)
})

test('stop cancels a pending reload', async () => {
  const { watcher, reloads } = harness()

  watcher.notified([news('share_created')])
  watcher.stop()
  await Bun.sleep(WAIT_MS * 3)

  expect(reloads()).toBe(0)
})
