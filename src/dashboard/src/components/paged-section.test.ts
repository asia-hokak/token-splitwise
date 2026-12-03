import { ApiError } from '@token-splitwise/sdk'
import { describe, expect, test } from 'bun:test'
import { errorMessage } from './paged-section'

describe('errorMessage', () => {
  test('a validation failure names each rejected field and why', () => {
    const error = new ApiError(
      400,
      'validation_failed',
      'request validation failed',
      {
        ends_at: 'must be in the future',
        group_id: "required unless you are friends with the provider's owner",
      }
    )
    expect(errorMessage(error)).toBe(
      "Ends at: must be in the future. Group id: required unless you are friends with the provider's owner."
    )
  })

  test('a field message that already ends a sentence gets one period', () => {
    const error = new ApiError(400, 'validation_failed', 'Validation failed.', {
      base_url: 'Private addresses are not allowed.',
    })
    expect(errorMessage(error)).toBe(
      'Base url: Private addresses are not allowed.'
    )
  })

  test('an API error without fields keeps its message', () => {
    expect(
      errorMessage(
        new ApiError(409, 'conflict', 'This request is no longer open.')
      )
    ).toBe('This request is no longer open.')
  })

  test('a reused Idempotency-Key says to start over', () => {
    expect(
      errorMessage(new ApiError(409, 'idempotency_conflict', 'reused key'))
    ).toBe(
      'This request was already sent with different data. Close the dialog and try again.'
    )
  })

  test('anything else falls back to a generic message', () => {
    expect(errorMessage('boom')).toBe('Something went wrong. Try again.')
  })
})
