import { createFileRoute } from '@tanstack/react-router'
import { Lend } from '@/features/lend'

export const Route = createFileRoute('/lend')({
  component: Lend,
})
