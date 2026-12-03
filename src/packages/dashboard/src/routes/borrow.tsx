import { createFileRoute } from '@tanstack/react-router'
import { Borrow } from '@/features/borrow'

export const Route = createFileRoute('/borrow')({
  component: Borrow,
})
