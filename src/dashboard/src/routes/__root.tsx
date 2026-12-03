import { createRootRoute } from '@tanstack/react-router'
import { AppShell } from '@/components/layout/app-shell'
import { NotFoundError } from '@/features/errors/not-found-error'

export const Route = createRootRoute({
  component: AppShell,
  notFoundComponent: NotFoundError,
})
