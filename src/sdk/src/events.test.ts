import { describe, expect, test } from 'bun:test'
import { type Notification, parseEvent } from './events'

const notification: Notification = {
  id: '01JD0000000000000000000000',
  kind: 'share_request',
  title: 'Bob asked to borrow your provider',
  created_at: '2026-12-04T10:15:30.123Z',
}

const encode = (value: unknown) => JSON.stringify(value)

describe('parseEvent accepts', () => {
  test('a minimal event', () => {
    expect(parseEvent(encode({ type: 'notification', notification }))).toEqual({
      type: 'notification',
      notification,
    })
  })

  test('every optional field', () => {
    const full: Notification = {
      ...notification,
      body: 'Until Friday, $5 cap',
      subject: { type: 'share_request', id: 'sr_1' },
      read_at: '2026-12-04T11:00:00+08:00',
    }
    expect(
      parseEvent(encode({ type: 'notification', notification: full }))
        .notification
    ).toEqual(full)
  })

  test('and drops unknown fields at every level', () => {
    const event = parseEvent(
      encode({
        type: 'notification',
        extra: true,
        notification: {
          ...notification,
          future_field: 1,
          subject: { type: 'share', id: 's_1', extra: 'x' },
        },
      })
    )
    expect(event).toEqual({
      type: 'notification',
      notification: {
        ...notification,
        subject: { type: 'share' as const, id: 's_1' },
      },
    })
  })

  test('without letting __proto__ through', () => {
    const event = parseEvent(
      `{"type":"notification","__proto__":{"polluted":true},"notification":${encode(notification)}}`
    )
    // JSON.parse makes `__proto__` an own key; only rebuilding the object removes it.
    expect(Object.hasOwn(event, '__proto__')).toBe(false)
  })

  test.each<Notification>([
    { ...notification, kind: 'password_changed' },
    {
      ...notification,
      kind: 'friend_request_accepted',
      subject: { type: 'friend_request', id: 'fr_1' },
    },
  ])('a $kind notification', (accepted) => {
    expect(
      parseEvent(encode({ type: 'notification', notification: accepted }))
        .notification
    ).toEqual(accepted)
  })
})

describe('parseEvent rejects', () => {
  const withNotification = (patch: Record<string, unknown>) =>
    encode({
      type: 'notification',
      notification: { ...notification, ...patch },
    })

  test.each([
    ['invalid JSON', '{"type":'],
    ['an empty string', ''],
    ['a JSON array', '[]'],
    ['a JSON string', '"notification"'],
    ['null', 'null'],
    ['an unknown type', encode({ type: 'ping', notification })],
    ['a missing notification', encode({ type: 'notification' })],
    [
      'a notification that is an array',
      encode({ type: 'notification', notification: [] }),
    ],
    ['a missing id', withNotification({ id: undefined })],
    ['an id with a slash', withNotification({ id: '../etc' })],
    ['an id that is too long', withNotification({ id: 'a'.repeat(65) })],
    ['an unknown kind', withNotification({ kind: 'share_deleted' })],
    ['an inherited-key kind', withNotification({ kind: 'toString' })],
    ['a numeric title', withNotification({ title: 7 })],
    ['a numeric body', withNotification({ body: 7 })],
    ['a date-only created_at', withNotification({ created_at: '2026-12-04' })],
    [
      'a nonsense created_at',
      withNotification({ created_at: '2026-13-45T99:99:99Z' }),
    ],
    ['April 31', withNotification({ created_at: '2024-04-31T00:00:00Z' })],
    [
      'February 29 outside a leap year',
      withNotification({ created_at: '2023-02-29T00:00:00Z' }),
    ],
    ['hour 24', withNotification({ created_at: '2024-01-01T24:00:00Z' })],
    ['a null read_at', withNotification({ read_at: null })],
    [
      'a subject with an unknown type',
      withNotification({ subject: { type: 'user', id: 'u_1' } }),
    ],
    [
      'a subject without an id',
      withNotification({ subject: { type: 'share' } }),
    ],
  ])('%s', (_label, data) => {
    expect(() => parseEvent(data)).toThrow(TypeError)
  })

  test('with a reason, not the payload', () => {
    expect(() => parseEvent('{"type":')).toThrow(
      new TypeError('Malformed event: data is not JSON')
    )
  })
})
