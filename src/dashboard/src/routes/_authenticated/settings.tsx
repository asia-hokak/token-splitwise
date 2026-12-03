import { createFileRoute } from '@tanstack/react-router'
import { SettingsPage } from '@/features/settings'
import { validateSettingsSearch } from '@/features/settings/search'

export const Route = createFileRoute('/_authenticated/settings')({
  validateSearch: validateSettingsSearch,
  component: SettingsPage,
})
