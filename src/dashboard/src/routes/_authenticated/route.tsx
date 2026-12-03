import { createFileRoute } from '@tanstack/react-router'
import { requireSession } from '@/lib/session'
import { AppShell } from '@/components/layout/app-shell'
import { SessionError, SessionPending } from '@/features/auth/session-states'

export const Route = createFileRoute('/_authenticated')({
  beforeLoad: ({ context, location }) =>
    requireSession(context.queryClient, location.href),
  component: AppShell,
  pendingComponent: SessionPending,
  errorComponent: SessionError,
})
