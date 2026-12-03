import { isStatus } from '@/lib/api'
import { errorMessage } from '@/components/paged-section'

export function describeError(error: unknown) {
  return isStatus(error, 403)
    ? "You don't have permission to do that."
    : errorMessage(error)
}
