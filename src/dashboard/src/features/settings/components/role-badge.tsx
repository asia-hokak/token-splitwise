import { Badge } from '@/components/ui/badge'
import type { Group } from '../queries'

const roleDisplay = {
  owner: { label: 'Owner', variant: 'default' },
  admin: { label: 'Admin', variant: 'secondary' },
  member: { label: 'Member', variant: 'outline' },
} as const

export function RoleBadge({ role }: { role: Group['my_role'] }) {
  const { label, variant } = roleDisplay[role]
  return <Badge variant={variant}>{label}</Badge>
}
