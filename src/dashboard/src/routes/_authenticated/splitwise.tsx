import { createFileRoute } from '@tanstack/react-router'
import { Splitwise } from '@/features/splitwise'

export const Route = createFileRoute('/_authenticated/splitwise')({
  component: Splitwise,
})
