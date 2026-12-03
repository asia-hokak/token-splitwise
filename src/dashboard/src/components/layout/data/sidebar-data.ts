import { Bell, HandCoins, Receipt, Settings, Share2 } from 'lucide-react'
import type { NavGroup } from '../types'

// Add a route here, not in the sidebar JSX.
export const navGroups: NavGroup[] = [
  {
    title: 'General',
    items: [
      { title: 'Borrow', url: '/borrow', icon: HandCoins },
      { title: 'Lend', url: '/lend', icon: Share2 },
      { title: 'Splitwise', url: '/splitwise', icon: Receipt },
      { title: 'Notifications', url: '/notifications', icon: Bell },
    ],
  },
  {
    title: 'Other',
    items: [{ title: 'Settings', url: '/settings', icon: Settings }],
  },
]
