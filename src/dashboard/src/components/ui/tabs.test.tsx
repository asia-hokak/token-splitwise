import { render, screen } from '@testing-library/react'
import { describe, expect, test } from 'bun:test'
import { Tabs, TabsList, TabsTrigger } from '@/components/ui/tabs'

describe('Tabs', () => {
  test('is a 32px list whose active tab is marked by a border, not a shadow', () => {
    render(
      <Tabs defaultValue='a'>
        <TabsList>
          <TabsTrigger value='a'>A</TabsTrigger>
        </TabsList>
      </Tabs>
    )

    expect(screen.getByRole('tablist').className.split(' ')).toContain('h-8')
    const trigger = screen.getByRole('tab').className.split(' ')
    expect(trigger).toContain('data-[state=active]:border-input')
    expect(trigger.filter((c) => c.includes('shadow-'))).toEqual([])
  })
})
