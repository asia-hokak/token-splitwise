import { ApiError, unwrap } from '@token-splitwise/sdk'
import { describe, expect, test } from 'bun:test'
import { createApiClient } from './config'
import { CommandError, failureMessage } from './errors'
import { HOSTILE, KEY, SESSION, stubFetch } from './test-support'

describe('failureMessage', () => {
  test.each([
    [404, undefined, 'That item does not exist or is not visible to you.'],
    [429, 30, 'Too many requests. Try again in 30 s.'],
    [429, undefined, 'Too many requests. Try again shortly.'],
    [
      503,
      undefined,
      'The Token Splitwise server failed (HTTP 503). Try again later.',
    ],
    [418, undefined, 'The request failed (HTTP 418).'],
  ])(
    'HTTP %i (Retry-After %p) becomes a short message',
    (status, retryAfter, message) => {
      const error = new ApiError(
        status,
        'some_code',
        'internal text the user should not see',
        {},
        retryAfter
      )
      expect(failureMessage(error)).toBe(message)
    }
  )

  test('a 400 shows the per-field reasons, not the generic validation message', () => {
    const error = new ApiError(
      400,
      'validation_failed',
      'request validation failed',
      {
        models: 'must be models of the provider',
        group_id: "required unless you are friends with the provider's owner",
      }
    )
    expect(failureMessage(error)).toBe(
      "The server rejected the request: models must be models of the provider; group_id required unless you are friends with the provider's owner"
    )
  })

  test('a 400 without fields shows the message as bounded plain text', () => {
    const error = new ApiError(
      400,
      'validation_failed',
      `line\none\u0007${'x'.repeat(300)}`
    )
    const message = failureMessage(error)
    expect(message).toStartWith('The server rejected the request: line one x')
    expect(message).not.toContain('\n')
    expect(message).toEndWith('…')
  })

  test("a 409 shows the server's reason", () => {
    const error = new ApiError(
      409,
      'conflict',
      'This request was withdrawn or already answered.'
    )
    expect(failureMessage(error)).toBe(
      'This request was withdrawn or already answered.'
    )
  })

  test('a 409 reason is shown as plain text', () => {
    const error = new ApiError(
      409,
      'conflict',
      '\u001b[2JThis share\u202e is\nalready\u0007 paused.'
    )
    expect(failureMessage(error)).toBe('[2JThis share is already paused.')
  })

  test.each(['', ' \n\u200b '])(
    'a 409 without a reason (%p) asks to run the command again',
    (message) => {
      expect(failureMessage(new ApiError(409, 'conflict', message))).toBe(
        'That changed in the meantime. Run the command again.'
      )
    }
  )

  test.each([
    [400, 'not_validation'],
    [409, 'not_a_conflict'],
  ])('a %i with the unknown code %p shows no server text', (status, code) => {
    const error = new ApiError(status, code, `${HOSTILE}${SESSION}`, {
      [KEY]: HOSTILE,
    })
    expect(failureMessage(error)).toBe(`The request failed (HTTP ${status}).`)
  })

  test('passes a CommandError message through unchanged', () => {
    expect(failureMessage(new CommandError('Pick a model first.'))).toBe(
      'Pick a model first.'
    )
  })
})

describe('failureMessage for a server that echoes the secrets', () => {
  const config = {
    apiBaseUrl: 'https://splitwise.test/api',
    proxyBaseUrl: 'https://splitwise.test/v1',
    sessionToken: SESSION,
    apiKey: KEY,
  }

  async function shown(status: number, body: string): Promise<string> {
    const { fetchImpl } = stubFetch(
      () =>
        new Response(body, {
          status,
          headers: { 'Content-Type': 'application/json' },
        })
    )
    const error = await unwrap(createApiClient(config, fetchImpl).GET('/me'))
      .then(() => undefined)
      .catch((caught: unknown) => caught)
    return failureMessage(error)
  }

  function expectRedacted(text: string) {
    expect(text).toContain('[redacted]')
    expect(text).not.toContain(SESSION)
    expect(text).not.toContain(KEY)
  }

  test('a 400 field reason and name show without the session token or API key', async () => {
    const text = await shown(
      400,
      JSON.stringify({
        error: {
          code: 'validation_failed',
          message: 'request validation failed',
          fields: {
            handle: `No user has the handle @x; you sent Bearer ${SESSION} and ${KEY}`,
            [KEY]: 'unknown field',
          },
        },
      })
    )
    expect(text).toStartWith(
      'The server rejected the request: handle No user has the handle @x; you sent Bearer [redacted]'
    )
    expectRedacted(text)
  })

  test('a 409 message shows without the session token or API key', async () => {
    const text = await shown(
      409,
      JSON.stringify({
        error: {
          code: 'conflict',
          message: `This share is already paused (${SESSION}, ${KEY}).`,
        },
      })
    )
    expect(text).toBe('This share is already paused ([redacted], [redacted]).')
  })

  test('a secret escaped in the JSON or split by an invisible character is still hidden', async () => {
    const escaped = `\\u${KEY.charCodeAt(0).toString(16).padStart(4, '0')}${KEY.slice(1)}`
    const split = `${SESSION.slice(0, 4)}\\u200b${SESSION.slice(4)}`
    const text = await shown(
      409,
      `{"error":{"code":"conflict","message":"${escaped} ${split}"}}`
    )
    expect(text).toBe('[redacted] [redacted]')
  })
})
