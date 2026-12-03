// Rebuilt from known fields only, so unknown keys (and `__proto__`) never reach the caller.
import type { components } from './generated/schema'

export type Event = components['schemas']['Event']
export type Notification = components['schemas']['Notification']
type NotificationKind = components['schemas']['NotificationKind']
type SubjectType = NonNullable<Notification['subject']>['type']

export const ID_PATTERN = /^[0-9A-Za-z_-]{1,64}$/
// RFC 3339 minus leap second 60, which a JS Date cannot hold.
const TIMESTAMP_PATTERN =
  /^(\d{4})-(\d{2})-(\d{2})[Tt]([01]\d|2[0-3]):[0-5]\d:[0-5]\d(\.\d+)?([Zz]|[+-]([01]\d|2[0-3]):[0-5]\d)$/

// A Record keyed by the generated union fails to compile if the contract adds or drops a value.
const NOTIFICATION_KINDS: Record<NotificationKind, true> = {
  friend_request: true,
  friend_request_accepted: true,
  password_changed: true,
  share_request: true,
  share_request_decided: true,
  share_created: true,
  share_changed: true,
  share_limit_near: true,
  share_limit_reached: true,
  share_expired: true,
  settlement_proposed: true,
  settlement_decided: true,
}
const SUBJECT_TYPES: Record<SubjectType, true> = {
  friend_request: true,
  share: true,
  share_request: true,
  settlement: true,
}

function fail(reason: string): never {
  throw new TypeError(`Malformed event: ${reason}`)
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function readId(value: unknown, field: string): string {
  if (typeof value !== 'string' || !ID_PATTERN.test(value))
    fail(`${field} is not an Id`)
  return value
}

// Date.parse would roll 2023-02-29 over into March, so the day is checked against its month.
function isCalendarDate(year: number, month: number, day: number): boolean {
  const date = new Date(0)
  date.setUTCFullYear(year, month - 1, day)
  return date.getUTCMonth() === month - 1 && date.getUTCDate() === day
}

function readTimestamp(value: unknown, field: string): string {
  const match = typeof value === 'string' && TIMESTAMP_PATTERN.exec(value)
  if (
    !match ||
    !isCalendarDate(Number(match[1]), Number(match[2]), Number(match[3]))
  ) {
    fail(`${field} is not a date-time`)
  }
  return match[0]
}

function readOneOf<T extends string>(
  value: unknown,
  allowed: Record<T, true>,
  field: string
): T {
  // Object.hasOwn, not `in`: inherited keys such as "toString" must not pass.
  if (typeof value !== 'string' || !Object.hasOwn(allowed, value)) {
    fail(`${field} has an unknown value`)
  }
  // Invariant: `value` is an own key of a Record<T, true>, so it is a T.
  return value as T
}

function readNotification(value: unknown): Notification {
  if (!isRecord(value)) fail('notification is not an object')
  if (typeof value.title !== 'string')
    fail('notification.title is not a string')
  const notification: Notification = {
    id: readId(value.id, 'notification.id'),
    kind: readOneOf(value.kind, NOTIFICATION_KINDS, 'notification.kind'),
    title: value.title,
    created_at: readTimestamp(value.created_at, 'notification.created_at'),
  }
  if (value.body !== undefined) {
    if (typeof value.body !== 'string')
      fail('notification.body is not a string')
    notification.body = value.body
  }
  if (value.subject !== undefined) {
    if (!isRecord(value.subject)) fail('notification.subject is not an object')
    notification.subject = {
      type: readOneOf(
        value.subject.type,
        SUBJECT_TYPES,
        'notification.subject.type'
      ),
      id: readId(value.subject.id, 'notification.subject.id'),
    }
  }
  if (value.read_at !== undefined) {
    notification.read_at = readTimestamp(value.read_at, 'notification.read_at')
  }
  return notification
}

/** Throws `TypeError` on invalid JSON or any shape the contract does not allow. */
export function parseEvent(data: string): Event {
  let raw: unknown
  try {
    raw = JSON.parse(data)
  } catch {
    fail('data is not JSON')
  }
  if (!isRecord(raw)) fail('payload is not an object')
  if (raw.type !== 'notification') fail('type is not "notification"')
  return {
    type: 'notification',
    notification: readNotification(raw.notification),
  }
}
