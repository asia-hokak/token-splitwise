// Imported by the route at module level, so it stays out of the lazy page chunk:
// keep it free of feature imports.
const tabs = ['profile', 'api-keys', 'friends', 'groups'] as const
export type SettingsTab = (typeof tabs)[number]

export function validateSettingsSearch(search: Record<string, unknown>): {
  tab?: SettingsTab
} {
  const tab = tabs.find((value) => value === search.tab)
  return tab ? { tab } : {}
}
