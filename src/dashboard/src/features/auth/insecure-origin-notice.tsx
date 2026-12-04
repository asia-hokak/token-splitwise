import { TriangleAlert } from 'lucide-react'
import { insecureOriginMessage, isInsecureOrigin } from '@/lib/api'

export function InsecureOriginNotice() {
  if (!isInsecureOrigin()) return null
  return (
    <p
      role='alert'
      className='flex items-start gap-2 rounded-md border border-warning p-3 text-sm'
    >
      <TriangleAlert
        aria-hidden
        className='mt-0.5 size-4 shrink-0 text-warning'
      />
      {insecureOriginMessage}
    </p>
  )
}
