import { createFileRoute } from '@tanstack/react-router'
import { Splitwise } from '@/features/splitwise'

export const Route = createFileRoute('/splitwise')({
  component: Splitwise,
})
