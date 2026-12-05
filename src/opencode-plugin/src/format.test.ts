import { afterEach, describe, expect, test } from 'bun:test'
import {
  MAX_PAGES,
  allPages,
  count,
  firstPage,
  followTerminalWidth,
  modelName,
  plain,
  selectWide,
  twinLabels,
  usd,
} from './format'
import { NOT_NUMBERS, fakeContext } from './test-support'

describe('plain', () => {
  test('keeps an emoji at the cut point whole', () => {
    const text = `${'x'.repeat(198)}\u{1f600}${'y'.repeat(10)}`

    expect(plain(text)).toBe(`${'x'.repeat(198)}\u{1f600}…`)
    expect(plain('ab\u{1f600}c', '', 3)).toBe('ab…')
  })

  test('removes lone surrogates', () => {
    expect(plain('a\ud83db\ude00c')).toBe('abc')
  })

  test('removes bidi and zero-width characters', () => {
    expect(plain('\u202eevil\u200b\u2066name\ufeff')).toBe('evilname')
  })

  test('neutralises escape sequences', () => {
    const shown = plain('\u001b[2J\u001b]0;pwned\u0007Eve')

    expect(shown).not.toContain('\u001b')
    expect(shown).not.toContain('\u0007')
    expect(shown).toBe('[2J ]0;pwned Eve')
  })

  test('collapses whitespace and control runs into one space', () => {
    expect(plain('  a \r\n\t b\u0000\u0000c  ')).toBe('a b c')
  })

  test('returns the fallback for missing or empty text', () => {
    expect(plain(undefined, 'someone')).toBe('someone')
    expect(plain(' \u200b\n\u202e ', 'someone')).toBe('someone')
  })
})

describe('usd', () => {
  test.each([
    ['4.99964', '$4.99964'],
    ['0.00036', '$0.00036'],
    ['5', '$5.00'],
    ['1e3', 'an unknown amount'],
  ])('shows %p as %p', (amount, shown) => {
    expect(usd({ amount, currency: 'USD' })).toBe(shown)
  })
})

describe('count', () => {
  test('uses the singular for one', () => {
    expect(count(1, 'model')).toBe('1 model')
    expect(count(2, 'model')).toBe('2 models')
  })

  test('shows a count the server sent as something other than a number as ?', () => {
    for (const bad of NOT_NUMBERS)
      expect(count(bad as number, 'member')).toBe('? members')
    expect(count(Number.NaN, 'member')).toBe('? members')
  })
})

describe('selectWide', () => {
  afterEach(() => followTerminalWidth(() => undefined))

  test('fits a row to the dialog OpenCode draws two cells inside a narrower terminal', async () => {
    const { ctx, shown } = fakeContext([undefined, undefined, undefined])
    const options = [
      {
        title: 'Team Kimi',
        value: 1,
        description:
          'from Alice Lender · starts 2026-12-07 06:30 UTC · $4.00 left · until 2026-12-14 06:30 UTC · kimi-k3',
        footer: 'scheduled, on request',
      },
    ]

    for (const columns of [80, 100, 200]) {
      followTerminalWidth(() => columns)
      await selectWide(ctx.ui, { title: 'Pick', options }, 'xlarge')
    }

    expect(shown.map((dialog) => dialog.options?.[0]?.description)).toEqual([
      'from Alice Lender',
      'from Alice Lender · starts 2026-12-07 06:30 UTC',
      'from Alice Lender · starts 2026-12-07 06:30 UTC · $4.00 left',
    ])
  })

  test('cuts a description at a detail boundary so the row fits the dialog', async () => {
    const { ctx, shown } = fakeContext([undefined, undefined])
    const options = [
      {
        title: 'Carol Title Mock',
        value: 1,
        description: `from Carol · no USD cap · until 2026-12-05 20:41 UTC · ${'model, '.repeat(3)}more`,
        footer: 'ready',
        category: 'Friends',
      },
      { title: 'Short', value: 2, description: 'from Bob · gpt-5' },
    ]

    await selectWide(ctx.ui, { title: 'Pick', options })
    await selectWide(ctx.ui, { title: 'Pick', options }, 'xlarge')

    expect(
      shown.map((dialog) => dialog.options?.map((o) => o.description))
    ).toEqual([
      [
        'from Carol · no USD cap · until 2026-12-05 20:41 UTC',
        'from Bob · gpt-5',
      ],
      [options[0]?.description, 'from Bob · gpt-5'],
    ])
  })

  test('ends a first detail wider than the room at a whole word and an ellipsis', async () => {
    const { ctx, shown } = fakeContext([undefined, undefined])
    const options = [
      {
        title: 'You paid Alexandra Northwood-Lindqvist $0.01',
        value: 1,
        description:
          'waiting for Alexandra Northwood-Lindqvist to confirm · Paying back the borrowed tokens',
        footer: '2026-12-03 20:59 UTC',
        category: 'History',
      },
      {
        title:
          "Alexandra Northwood-Lindqvist asks for Bob's Second Provider For Requests From Friends And Groups",
        value: 2,
        description:
          '“Quick personal experiment” · bob-second-model-long-identifier-one · no USD cap',
      },
    ]

    await selectWide(ctx.ui, { title: 'Pick', options })
    await selectWide(ctx.ui, { title: 'Pick', options }, 'xlarge')

    expect(
      shown.map((dialog) => dialog.options?.map((o) => o.description))
    ).toEqual([
      ['waiting for…', '“Quick personal…'],
      [
        'waiting for Alexandra Northwood-Lindqvist…',
        '“Quick personal experiment”',
      ],
    ])
  })

  test('drops the description when not even its first word fits', async () => {
    const { ctx, shown } = fakeContext([undefined])

    await selectWide(ctx.ui, {
      title: 'Pick',
      options: [
        {
          title:
            '$0.02 from Alexandra Northwood-Lindqvist, Platform Engineering Team Lead EU',
          value: 1,
          description: 'confirm or reject · lunch money',
          footer: '2026-12-03 20:59 UTC',
        },
      ],
    })

    expect(shown[0]?.options?.[0]?.description).toBeUndefined()
  })

  test('leaves the category out of the room, as OpenCode draws it as a group header', async () => {
    const { ctx, shown } = fakeContext([undefined])

    await selectWide(
      ctx.ui,
      {
        title: 'Settlements',
        options: [
          {
            title:
              '$0.03 from Alexandra Northwood-Lindqvist, Platform Engineering Team Lead EU',
            value: 1,
            description: 'confirm or reject · team coffee',
            footer: '2026-12-03 21:15 UTC',
            category: 'Waiting for your confirmation',
          },
        ],
      },
      'xlarge'
    )

    expect(shown[0]?.options?.[0]?.description).toBe('confirm or reject')
  })
})

describe('allPages', () => {
  const page = (items: string[], next_cursor: string | null) => ({
    items,
    next_cursor,
  })

  test('follows next_cursor and returns every page', async () => {
    const cursors: (string | undefined)[] = []

    const all = await allPages(async (cursor) => {
      cursors.push(cursor)
      return cursor === undefined ? page(['a'], 'c2') : page(['b'], null)
    })

    expect(cursors).toEqual([undefined, 'c2'])
    expect(all).toEqual({ items: ['a', 'b'], next_cursor: null })
    expect(firstPage('List', all)).toBe('List')
  })

  test('stops after MAX_PAGES and keeps the truncation marker', async () => {
    let calls = 0

    const all = await allPages(async () => page([`i${++calls}`], `c${calls}`))

    expect(calls).toBe(MAX_PAGES)
    expect(all.items).toHaveLength(MAX_PAGES)
    expect(firstPage('List', all)).toBe(`List (first ${MAX_PAGES})`)
  })

  test('stops when the server repeats a cursor', async () => {
    let calls = 0

    const all = await allPages(async () => page([`i${++calls}`], 'same'))

    expect(calls).toBe(2)
    expect(firstPage('List', all)).toBe('List (first 2)')
  })
})

describe('modelName', () => {
  const borrowed = {
    owned_by: 'bob',
    provider_display_name: 'Bob Anthropic',
    own: false,
  }

  test('names a single share exactly as before, with no twin label', () => {
    expect(modelName(borrowed, 'sh_1/claude-sonnet-4-5')).toBe(
      "claude-sonnet-4-5 · bob's Bob Anthropic"
    )
    expect(modelName(borrowed, 'sh_1/claude-sonnet-4-5', undefined)).toBe(
      "claude-sonnet-4-5 · bob's Bob Anthropic"
    )
  })

  test('appends a twin label to a borrowed model', () => {
    expect(modelName(borrowed, 'sh_1/claude-sonnet-4-5', '$50 limit')).toBe(
      "claude-sonnet-4-5 · bob's Bob Anthropic · $50 limit"
    )
  })
})

describe('twinLabels', () => {
  const twin = (id: string, ends_at: string, usd_limit?: string) => ({
    id,
    terms: {
      ends_at,
      ...(usd_limit !== undefined && {
        usd_limit: { amount: usd_limit, currency: 'USD' as const },
      }),
    },
  })
  const A = '0194f3a2-7c1e-7000-8000-00000000a1b2'
  const B = '0194f3a2-7c1f-7000-8000-00000000c3d4'

  test('labels no share alone', () => {
    expect(twinLabels([twin(A, '2026-12-31T00:00:00Z', '50')])).toEqual(
      new Map()
    )
  })

  test('tells twins apart by end date when the dates differ', () => {
    expect(
      twinLabels([
        twin(A, '2026-12-31T00:00:00Z', '50'),
        twin(B, '2027-01-07T12:30:00Z', '50'),
      ])
    ).toEqual(
      new Map([
        [A, 'until 2026-12-31 00:00 UTC'],
        [B, 'until 2027-01-07 12:30 UTC'],
      ])
    )
  })

  test('tells twins with the same end apart by USD limit', () => {
    expect(
      twinLabels([
        twin(A, '2026-12-31T00:00:00Z', '50'),
        twin(B, '2026-12-31T00:00:00Z'),
      ])
    ).toEqual(
      new Map([
        [A, '$50.00 limit'],
        [B, 'no USD cap'],
      ])
    )
  })

  test('tells identical twins apart by the end of the share id, where UUIDv7 ids differ', () => {
    expect(
      twinLabels([
        twin(A, '2026-12-31T00:00:00Z', '50'),
        twin(B, '2026-12-31T00:00:00Z', '50'),
      ])
    ).toEqual(
      new Map([
        [A, 'share a1b2'],
        [B, 'share c3d4'],
      ])
    )
  })

  test('falls back to the share id when terms are unknown', () => {
    expect(
      twinLabels([{ id: A }, twin(B, '2027-01-07T12:30:00Z', '50')])
    ).toEqual(
      new Map([
        [A, 'share a1b2'],
        [B, 'share c3d4'],
      ])
    )
  })

  test('shows a share id from the server as plain text', () => {
    const labels = twinLabels([{ id: 'x\u001b[31m' }, { id: 'y\u202eab' }])
    expect([...labels.values()]).toEqual(['share [31m', 'share yab'])
  })
})
