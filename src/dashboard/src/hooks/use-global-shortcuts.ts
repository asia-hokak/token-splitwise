import { useNavigate } from '@tanstack/react-router'
import { useShortcut } from './use-shortcut'

export function useGlobalShortcuts() {
  const navigate = useNavigate()
  useShortcut('settings', () => void navigate({ to: '/settings' }))
}
