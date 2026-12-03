import { ApiError } from '@token-splitwise/sdk'
import { describe, expect, test } from 'bun:test'
import { CommandError, failureMessage } from './errors'

describe('failureMessage', () => {
  test.each([
    [404, undefined, 'That item does not exist or is not visible to you.'],
    [409, undefined, 'That changed in the meantime. Run the command again.'],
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

  test('passes a CommandError message through unchanged', () => {
    expect(failureMessage(new CommandError('Pick a model first.'))).toBe(
      'Pick a model first.'
    )
  })
})
