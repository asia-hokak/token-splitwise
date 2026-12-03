import { describe, expect, test } from 'bun:test'
import { parseEvent } from './events'
import {
  formatAmount,
  formatUsd,
  fromNano,
  parseAmount,
  parsePositiveAmount,
  toNano,
} from './money'

const contract: unknown = Bun.YAML.parse(
  await Bun.file(`${import.meta.dir}/../../../contracts/openapi.yaml`).text()
)

function schemaAt(path: string): unknown {
  return `components.schemas.${path}`
    .split('.')
    .reduce<unknown>(
      (node, key) =>
        typeof node === 'object' && node !== null
          ? Reflect.get(node, key)
          : undefined,
      contract
    )
}

function schemaPattern(path: string): RegExp {
  const pattern = schemaAt(path)
  if (typeof pattern !== 'string') throw new Error(`no pattern at ${path}`)
  return new RegExp(pattern, 'u')
}

function schemaStrings(path: string): string[] {
  const values = schemaAt(path)
  if (!Array.isArray(values) || !values.every((v) => typeof v === 'string')) {
    throw new Error(`no string list at ${path}`)
  }
  return values
}

const MONEY_AMOUNT = schemaPattern('Money.properties.amount.pattern')
const POSITIVE_AMOUNT = schemaPattern(
  'PositiveMoney.allOf.1.properties.amount.pattern'
)
const ID = schemaPattern('Id.pattern')
const KINDS = schemaStrings('NotificationKind.enum')
const SUBJECT_TYPES = schemaStrings(
  'Notification.properties.subject.properties.type.enum'
)
const EVENT_TYPE = schemaAt('Event.properties.type.const')
const REQUIRED_PATHS = [
  ...schemaStrings('Event.required'),
  ...schemaStrings('Notification.required').map((key) => `notification.${key}`),
  ...schemaStrings('Notification.properties.subject.required').map(
    (key) => `notification.subject.${key}`
  ),
]

const NANO_LIMIT = 2n ** 63n

const seedOverride = process.env.SDK_PROPERTY_SEED
const SEED = seedOverride
  ? Number(seedOverride) >>> 0
  : Math.floor(Math.random() * 2 ** 32)

function generator(seed: number) {
  let state = seed
  const next = () => {
    state = (state + 0x6d2b79f5) | 0
    let t = Math.imul(state ^ (state >>> 15), state | 1)
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61)
    return ((t ^ (t >>> 14)) >>> 0) / 2 ** 32
  }
  const int = (min: number, max: number) =>
    min + Math.floor(next() * (max - min + 1))
  const pick = <T>(items: readonly T[]): T => {
    const item = items[int(0, items.length - 1)]
    if (item === undefined) throw new Error('pick needs a non-empty list')
    return item
  }
  return {
    int,
    pick,
    chance: (probability: number) => next() < probability,
    string: (chars: readonly string[], min: number, max: number) =>
      Array.from({ length: int(min, max) }, () => pick(chars)).join(''),
  }
}
type Gen = ReturnType<typeof generator>

function forAll<T>(
  arbitrary: (gen: Gen) => T,
  property: (value: T) => void,
  runs = 3000
): void {
  const gen = generator(SEED)
  for (let run = 0; run < runs; run++) {
    const value = arbitrary(gen)
    try {
      property(value)
    } catch (error) {
      const reason = error instanceof Error ? error.message : String(error)
      throw new Error(
        `SDK_PROPERTY_SEED=${SEED} run ${run} input ${Bun.inspect(value).slice(0, 2000)}\n${reason}`,
        { cause: error }
      )
    }
  }
}

const DIGITS = [...'0123456789']
const AMOUNT_NOISE = [
  ...'0123456789-+.eE ,_x',
  '\n',
  '\t',
  '\u00a0',
  '\u200b',
  '٣',
  '０',
]

function nearAmount(gen: Gen): string {
  switch (gen.int(0, 2)) {
    case 0:
      return gen.string(AMOUNT_NOISE, 0, 24)
    case 1: {
      const sign = gen.pick(['', '', '', '', '-', '-', '+', '--', ' '])
      const whole = gen.chance(0.2)
        ? gen.pick(['', '0', '00'])
        : gen.string(DIGITS, 1, 12)
      const fraction = gen.pick([
        '',
        '',
        '.',
        `.${'0'.repeat(gen.int(1, 10))}`,
        `.${gen.string(DIGITS, 1, 11)}`,
      ])
      const suffix = gen.chance(0.7)
        ? ''
        : gen.pick(['e3', 'E-9', ' ', '\n', '٣', '0'])
      return sign + whole + fraction + suffix
    }
    default: {
      const base = gen.pick([NANO_LIMIT, 10n ** 18n, 10n ** 19n])
      const offset = gen.pick([gen.int(-3, 3), gen.int(-3000, 3000)])
      const nano = base + BigInt(offset) * gen.pick([1n, 10n ** 9n])
      const digits = nano.toString()
      const fraction = `${digits.slice(-9)}${gen.chance(0.2) ? '0' : ''}`
      return `${gen.pick(['', '-'])}${digits.slice(0, -9)}.${gen.chance(0.5) ? fraction.replace(/0+$/, '') : fraction}`
    }
  }
}

function belowNanoLimit(amount: string): boolean {
  const [whole = '', fraction = ''] = amount.replace(/^-/, '').split('.')
  const digits = whole.padStart(10, '0') + fraction.padEnd(9, '0')
  return digits < NANO_LIMIT.toString()
}

function canonical(amount: string): string {
  const negative = amount.startsWith('-')
  const [whole = '', fraction = ''] = amount.slice(negative ? 1 : 0).split('.')
  const trimmed = fraction.replace(/0+$/, '')
  const body = trimmed ? `${whole}.${trimmed}` : whole
  return negative && body !== '0' ? `-${body}` : body
}

function withSign(gen: Gen, magnitude: bigint): bigint {
  return gen.chance(0.5) ? -magnitude : magnitude
}

function int64Nano(gen: Gen): bigint {
  switch (gen.int(0, 3)) {
    case 0:
      return withSign(gen, BigInt(gen.int(0, 1000)))
    case 1:
      return withSign(gen, BigInt(gen.string(DIGITS, 1, 19)) % NANO_LIMIT)
    case 2:
      return withSign(gen, NANO_LIMIT - 1n - BigInt(gen.int(0, 1000)))
    default:
      return withSign(
        gen,
        10n ** BigInt(gen.int(0, 18)) + BigInt(gen.int(-1, 1))
      )
  }
}

function expectThrows(run: () => unknown, type: typeof Error): Error {
  try {
    run()
  } catch (error) {
    if (error instanceof type) return error
    throw new Error(`expected ${type.name}, got ${String(error)}`, {
      cause: error,
    })
  }
  throw new Error(`expected ${type.name}, but it returned`)
}

describe('money parsing agrees with the contract', () => {
  test('parseAmount and toNano accept exactly the in-range contract amounts', () => {
    let accepted = 0
    forAll(nearAmount, (amount) => {
      if (MONEY_AMOUNT.test(amount) && belowNanoLimit(amount)) {
        accepted++
        expect(formatAmount(parseAmount(amount))).toBe(canonical(amount))
        expect(toNano({ amount, currency: 'USD' })).toBe(parseAmount(amount))
      } else {
        expectThrows(() => parseAmount(amount), TypeError)
        expectThrows(() => toNano({ amount, currency: 'USD' }), TypeError)
      }
    })
    expect(accepted).toBeGreaterThan(300)
  })

  test('parsePositiveAmount accepts exactly the contract PositiveMoney amounts', () => {
    let accepted = 0
    forAll(nearAmount, (amount) => {
      if (MONEY_AMOUNT.test(amount) && POSITIVE_AMOUNT.test(amount)) {
        accepted++
        const nano = parsePositiveAmount(amount)
        expect(nano > 0n && nano < 10n ** 18n).toBe(true)
      } else {
        expectThrows(() => parsePositiveAmount(amount), TypeError)
      }
    })
    expect(accepted).toBeGreaterThan(150)
  })

  test('formatAmount round-trips every int64 nano value in canonical form', () => {
    forAll(int64Nano, (nano) => {
      const amount = formatAmount(nano)
      expect(amount).toMatch(MONEY_AMOUNT)
      expect(amount).toBe(canonical(amount))
      expect(parseAmount(amount)).toBe(nano)
    })
  })

  test('formatAmount throws RangeError for every |nano| >= 2^63', () => {
    forAll(
      (gen) => withSign(gen, NANO_LIMIT + BigInt(gen.string(DIGITS, 1, 25))),
      (nano) => {
        expectThrows(() => formatAmount(nano), RangeError)
      }
    )
  })

  test.each([
    [NANO_LIMIT - 1n, '9223372036.854775807'],
    [-(NANO_LIMIT - 1n), '-9223372036.854775807'],
    [0n, '0'],
    [-0n, '0'],
    [1n, '0.000000001'],
    [-1n, '-0.000000001'],
    [10n ** 9n, '1'],
    [-(10n ** 9n), '-1'],
    [10n ** 18n - 1n, '999999999.999999999'],
    [10n ** 18n, '1000000000'],
    [-(10n ** 18n), '-1000000000'],
  ])('edge %p formats as %p and parses back', (nano, amount) => {
    expect(formatAmount(nano)).toBe(amount)
    expect(parseAmount(amount)).toBe(nano)
  })

  test.each([NANO_LIMIT, -NANO_LIMIT])('edge %p is out of range', (nano) => {
    expectThrows(() => formatAmount(nano), RangeError)
  })

  test.each([
    '9223372036.854775808',
    '-9223372036.854775808',
    '9999999999.999999999',
    '9999999999',
    '10000000000',
  ])('edge %p does not parse', (amount) => {
    expectThrows(() => parseAmount(amount), TypeError)
  })
})

function referenceUsd(nano: bigint, digits: number): string {
  const step = 10n ** BigInt(9 - digits)
  const magnitude = nano < 0n ? -nano : nano
  const units = (2n * magnitude + step) / (2n * step)
  const text = units.toString().padStart(digits + 1, '0')
  const whole = text.slice(0, -digits).replace(/\B(?=(\d{3})+$)/g, ',')
  const sign = nano < 0n && units > 0n ? '-' : ''
  return `${sign}$${whole}.${text.slice(-digits)}`
}

test('formatUsd matches a bigint reference for every int64 nano and 2-9 digits', () => {
  forAll(
    (gen) => {
      const digits = gen.int(2, 9)
      const step = 10n ** BigInt(9 - digits)
      const nearHalf =
        BigInt(gen.int(0, 10 ** 6)) * step + step / 2n + BigInt(gen.int(-1, 1))
      const nano = gen.chance(0.5) ? int64Nano(gen) : withSign(gen, nearHalf)
      return { nano, digits }
    },
    ({ nano, digits }) => {
      const display = referenceUsd(nano, digits)
      expect(formatUsd(nano, { fractionDigits: digits })).toBe(display)
      expect(formatUsd(fromNano(nano), { fractionDigits: digits })).toBe(
        display
      )
    }
  )
})

test("formatUsd 'exact' shows every digit of every int64 nano, at least 2", () => {
  forAll(int64Nano, (nano) => {
    const amount = formatAmount(nano)
    const fraction = amount.split('.')[1] ?? ''
    const display = referenceUsd(nano, Math.max(2, fraction.length))
    expect(formatUsd(nano, { fractionDigits: 'exact' })).toBe(display)
    expect(formatUsd(fromNano(nano), { fractionDigits: 'exact' })).toBe(display)
    const digits = display.replace(/[$,]/g, '')
    expect(parseAmount(digits)).toBe(nano)
    if (fraction.length >= 2) expect(digits).toBe(amount)
  })
})

type Payload = Record<string, unknown>

const ID_CHARS = [
  ...'0123456789ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz_-',
]
const NON_ID_CHARS = [...' /.:+%\n\u0000é٣', '😀']
const TEXT_CHARS = [...'aZ09 "\\/{}\n\u0000\u2028\u202eé', '😀', '\ud800']
const PROTO_KEYS = [
  '__proto__',
  'constructor',
  'prototype',
  'toString',
  'hasOwnProperty',
]

function validId(gen: Gen): string {
  const length = gen.chance(0.2) ? gen.pick([1, 64]) : gen.int(1, 64)
  const id = gen.string(ID_CHARS, length, length)
  if (!ID.test(id)) throw new Error(`generated id ${id} breaks the contract`)
  return id
}

function invalidId(gen: Gen, marker: string): string {
  for (;;) {
    const id = validId(gen)
    const at = gen.int(0, id.length)
    const candidate = gen.pick([
      '',
      `${marker}${gen.string(ID_CHARS, 64, 2000)}`,
      `${id.slice(0, at)}${gen.pick(NON_ID_CHARS)}${id.slice(at)}${marker}`,
    ])
    if (!ID.test(candidate)) return candidate
  }
}

function invalidChoice(gen: Gen, allowed: string[], marker: string): string {
  for (;;) {
    const choice = gen.pick(allowed)
    const candidate = gen.pick([
      ...PROTO_KEYS,
      ...KINDS,
      ...SUBJECT_TYPES,
      marker,
      `${choice} `,
      choice.toUpperCase(),
      `${choice}${'_'.repeat(gen.int(1, 5000))}`,
    ])
    if (!allowed.includes(candidate)) return candidate
  }
}

function daysInMonth(year: number, month: number): number {
  const leap = year % 4 === 0 && (year % 100 !== 0 || year % 400 === 0)
  if (month === 2) return leap ? 29 : 28
  return [4, 6, 9, 11].includes(month) ? 30 : 31
}

const pad = (value: number, width = 2) => String(value).padStart(width, '0')

function timestampParts(gen: Gen) {
  const year = gen.int(0, 9999)
  const month = gen.int(1, 12)
  const offset = `${gen.pick(['+', '-'])}${pad(gen.int(0, 23))}:${pad(gen.int(0, 59))}`
  return {
    year: pad(year, 4),
    month: pad(month),
    day: pad(gen.int(1, daysInMonth(year, month))),
    separator: gen.pick(['T', 't']),
    hour: pad(gen.int(0, 23)),
    minute: pad(gen.int(0, 59)),
    second: pad(gen.int(0, 59)),
    fraction: gen.chance(0.5) ? `.${gen.string(DIGITS, 1, 12)}` : '',
    offset: gen.pick(['Z', 'z', offset]),
  }
}

function joinTimestamp(parts: ReturnType<typeof timestampParts>): string {
  const { year, month, day, separator, hour, minute, second } = parts
  return `${year}-${month}-${day}${separator}${hour}:${minute}:${second}${parts.fraction}${parts.offset}`
}

function invalidTimestamp(gen: Gen): string {
  const parts = timestampParts(gen)
  const year = Number(parts.year)
  const month = Number(parts.month)
  const sign = gen.pick(['+', '-'])
  switch (gen.int(0, 11)) {
    case 0:
      parts.month = gen.pick(['00', '13', '99'])
      break
    case 1:
      parts.day = gen.chance(0.2)
        ? '00'
        : pad(daysInMonth(year, month) + gen.pick([1, 1, 2, 60]))
      break
    case 2:
      parts.hour = pad(gen.int(24, 99))
      if (gen.chance(0.5)) Object.assign(parts, { minute: '00', second: '00' })
      break
    case 3:
      parts.minute = pad(gen.int(60, 99))
      break
    case 4:
      parts.second = pad(gen.int(61, 99))
      break
    case 5:
      parts.offset = `${sign}${pad(gen.int(24, 99))}:00`
      break
    case 6:
      parts.offset = `${sign}00:${pad(gen.int(60, 99))}`
      break
    case 7:
      parts.separator = gen.pick([' ', '_', ''])
      break
    case 8:
      parts.offset = gen.pick(['', '+0000', '+00', 'UTC'])
      break
    case 9:
      parts.fraction = gen.pick(['.', ',5', '.5.5'])
      break
    case 10:
      parts.year = gen.pick(['99', '20240', '٢٠٢٤'])
      break
    default:
      return `${gen.pick([' ', '\n', ''])}${joinTimestamp(parts)}${gen.pick([' ', '\n'])}`
  }
  return joinTimestamp(parts)
}

function text(gen: Gen, marker: string): string {
  const size = gen.chance(0.01) ? 100_000 : gen.int(0, 40)
  return `${gen.string(TEXT_CHARS, size, size)}${marker}`
}

function validEvent(gen: Gen, marker: string, subjectChance = 0.5): Payload {
  const notification: Payload = {
    id: gen.chance(0.3) ? marker : validId(gen),
    kind: gen.pick(KINDS),
    title: text(gen, marker),
    created_at: joinTimestamp(timestampParts(gen)),
  }
  if (gen.chance(0.5)) notification.body = text(gen, marker)
  if (gen.chance(subjectChance)) {
    notification.subject = { type: gen.pick(SUBJECT_TYPES), id: validId(gen) }
  }
  if (gen.chance(0.5)) {
    notification.read_at = joinTimestamp(timestampParts(gen))
  }
  return { type: EVENT_TYPE, notification }
}

function junk(gen: Gen, marker: string, depth = gen.int(0, 4)): unknown {
  if (gen.chance(0.02)) {
    let nested: unknown = marker
    for (let level = gen.int(50, 3000); level > 0; level--) nested = [nested]
    return nested
  }
  if (depth === 0) {
    return gen.pick([null, true, false, 0, -1, 1.5, 1e308, '', marker])
  }
  const children = Array.from({ length: gen.int(0, 3) }, () =>
    junk(gen, marker, depth - 1)
  )
  return gen.chance(0.5)
    ? children
    : Object.fromEntries(
        children.map((child, i) => [
          gen.pick([...PROTO_KEYS, marker, `k${i}`]),
          child,
        ])
      )
}

function junkOtherThanString(gen: Gen, marker: string): unknown {
  for (;;) {
    const value = junk(gen, marker)
    if (typeof value !== 'string') return value
  }
}

function isPayload(value: unknown): value is Payload {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function parentOf(event: Payload, path: string): [Payload, string] {
  const keys = path.split('.')
  const last = keys.pop() ?? ''
  let node = event
  for (const key of keys) {
    const child = node[key]
    if (!isPayload(child)) throw new Error(`no object at ${key} in ${path}`)
    node = child
  }
  return [node, last]
}

function withField(event: Payload, path: string, value: unknown): Payload {
  const copy = structuredClone(event)
  const [parent, key] = parentOf(copy, path)
  if (value === undefined) delete parent[key]
  else parent[key] = value
  return copy
}

const FIELDS = [
  ['type', 'constant'],
  ['notification', 'object'],
  ['notification.id', 'id'],
  ['notification.kind', 'kind'],
  ['notification.title', 'string'],
  ['notification.body', 'string'],
  ['notification.subject', 'object'],
  ['notification.subject.type', 'subjectType'],
  ['notification.subject.id', 'id'],
  ['notification.created_at', 'timestamp'],
  ['notification.read_at', 'timestamp'],
] as const

function invalidValue(
  gen: Gen,
  kind: (typeof FIELDS)[number][1],
  marker: string
): unknown {
  if (kind === 'object') return junk(gen, marker)
  if (gen.chance(0.3)) return junkOtherThanString(gen, marker)
  switch (kind) {
    case 'constant':
      return invalidChoice(gen, [String(EVENT_TYPE)], marker)
    case 'id':
      return invalidId(gen, marker)
    case 'kind':
      return invalidChoice(gen, KINDS, marker)
    case 'subjectType':
      return invalidChoice(gen, SUBJECT_TYPES, marker)
    case 'timestamp':
      return invalidTimestamp(gen)
    case 'string':
      return junkOtherThanString(gen, marker)
  }
}

const MUTATIONS: ((gen: Gen, event: Payload, marker: string) => string)[] = [
  (gen, event, marker) => {
    const [path, kind] = gen.pick(FIELDS)
    return JSON.stringify(
      withField(event, path, invalidValue(gen, kind, marker))
    )
  },
  (gen, event) =>
    JSON.stringify(withField(event, gen.pick(REQUIRED_PATHS), undefined)),
  (gen, event) => {
    const key = gen.pick(PROTO_KEYS)
    const path = gen.pick(['notification', 'notification.subject'])
    const [parent, field] = parentOf(event, path)
    const wrapped = gen.chance(0.2)
      ? { [key]: event }
      : withField(event, path, { [key]: parent[field] })
    return JSON.stringify(wrapped)
  },
  (gen, event) => {
    const json = JSON.stringify(event)
    return gen.pick([
      json.slice(0, gen.int(0, json.length - 1)),
      `\ufeff${json}`,
      `${json}${gen.pick([',', '}', ']', 'x'])}`,
      `${json.slice(0, -1)},}`,
      json.replaceAll('"', "'"),
    ])
  },
  (gen, event, marker) =>
    JSON.stringify(
      gen.pick([[event], marker, 0, null, true, [junk(gen, marker)]])
    ),
]

function expectRejected(data: string, marker: string): void {
  const error = expectThrows(() => parseEvent(data), TypeError)
  expect(error.message).not.toContain(marker)
}

const newMarker = (gen: Gen) => `MK${gen.string(ID_CHARS.slice(0, 62), 12, 12)}`

describe('parseEvent agrees with the contract', () => {
  test('accepts every valid event unchanged', () => {
    forAll(
      (gen) => validEvent(gen, newMarker(gen)),
      (event) => {
        const parsed: unknown = parseEvent(JSON.stringify(event))
        expect(parsed).toStrictEqual(event)
      }
    )
  })

  test('drops unknown fields at every level without polluting prototypes', () => {
    forAll(
      (gen) => {
        const marker = newMarker(gen)
        const event = validEvent(gen, marker, 1)
        const extras = () =>
          Object.fromEntries(
            Array.from({ length: gen.int(1, 4) }, () => [
              gen.pick([...PROTO_KEYS, marker, 'future_field']),
              gen.chance(0.5) ? { [marker]: true } : junk(gen, marker),
            ])
          )
        const [notification] = parentOf(event, 'notification.id')
        const [subject] = parentOf(event, 'notification.subject.id')
        const json = JSON.stringify({
          ...event,
          ...extras(),
          notification: {
            ...notification,
            ...extras(),
            subject: { ...subject, ...extras() },
          },
        })
        return { event, json, marker }
      },
      ({ event, json, marker }) => {
        const parsed: unknown = parseEvent(json)
        expect(parsed).toStrictEqual(event)
        expect(Reflect.get({}, marker)).toBeUndefined()
      }
    )
  })

  test('rejects every invalid payload with a TypeError that does not echo it', () => {
    forAll(
      (gen) => {
        const marker = newMarker(gen)
        const event = validEvent(gen, marker, 1)
        return { data: gen.pick(MUTATIONS)(gen, event, marker), marker }
      },
      ({ data, marker }) => expectRejected(data, marker)
    )
  })

  test('rejects every created_at and read_at that is not a date-time', () => {
    forAll(
      (gen) => {
        const marker = newMarker(gen)
        const path = gen.pick([
          'notification.created_at',
          'notification.read_at',
        ])
        const event = withField(
          validEvent(gen, marker),
          path,
          invalidTimestamp(gen)
        )
        return { data: JSON.stringify(event), marker }
      },
      ({ data, marker }) => expectRejected(data, marker)
    )
  })
})
