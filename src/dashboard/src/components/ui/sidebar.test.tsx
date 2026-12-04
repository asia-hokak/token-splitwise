import { setPlatform } from '@/test/platform'
import { act, render, screen } from '@testing-library/react'
import { describe, expect, test } from 'bun:test'
import { SidebarProvider, SidebarTrigger } from './sidebar'

function focusTrigger() {
  render(
    <SidebarProvider>
      <SidebarTrigger />
    </SidebarProvider>
  )
  const trigger = screen.getByRole('button', { name: 'Toggle Sidebar' })
  act(() => trigger.focus())
  return trigger
}

describe('SidebarTrigger', () => {
  test('shows the mod+b hint when focused from the keyboard', async () => {
    setPlatform('Linux x86_64')
    const trigger = focusTrigger()

    const hint = await screen.findByRole('tooltip')
    expect(hint.textContent).toStartWith('Toggle sidebar')
    expect(hint.textContent).toEndWith('Control B')
    expect(trigger.getAttribute('aria-describedby')).toBe(hint.id)
  })

  test('shows no hint on a phone, where focus returns to it from the sheet', async () => {
    const { happyDOM } = window as unknown as {
      happyDOM: { setViewport: (size: { width: number }) => void }
    }
    const previousWidth = window.innerWidth
    happyDOM.setViewport({ width: 375 })
    try {
      focusTrigger()
      await new Promise((resolve) => setTimeout(resolve, 50))
      expect(screen.queryByRole('tooltip') === null).toBe(true)
    } finally {
      happyDOM.setViewport({ width: previousWidth })
    }
  })
})
