// Imported by the route at module level, so it stays out of the lazy page chunk:
// keep it free of feature imports.
export const settingsTabs = [
  { tab: 'profile', label: 'Profile' },
  { tab: 'api-keys', label: 'API keys' },
  { tab: 'friends', label: 'Friends' },
  { tab: 'groups', label: 'Groups' },
  { tab: 'appearance', label: 'Appearance' },
] as const
export type SettingsTab = (typeof settingsTabs)[number]['tab']

export function validateSettingsSearch(search: Record<string, unknown>): {
  tab?: SettingsTab
} {
  const tab = settingsTabs.find(({ tab }) => tab === search.tab)?.tab
  return tab ? { tab } : {}
}
