import { For, Show, createSignal, onCleanup, onMount } from 'solid-js'
import { useSearchParams } from '@solidjs/router'
import { Page } from '@/components/page'
import { Tabs } from '@/vendor/opencode-ui/src/navigation/tabs/tabs'
import { ApiKeysSection, ConnectOpenCodeCard } from './api-keys'
import { Appearance } from './appearance'
import { FriendRequests, FriendsList } from './friends'
import { GroupsSection } from './groups'
import { ProfileCard, SecurityCard } from './profile'

export const settingsTabs = [
  { tab: 'profile', label: 'Profile' },
  { tab: 'api-keys', label: 'API keys' },
  { tab: 'friends', label: 'Friends' },
  { tab: 'groups', label: 'Groups' },
  { tab: 'appearance', label: 'Appearance' },
] as const
type SettingsTab = (typeof settingsTabs)[number]['tab']

// The tab lives in ?tab=, and choosing one pushes a history entry, so Back
// returns to the previous tab. An unknown value shows the first tab.
export default function SettingsPage() {
  const [search, setSearch] = useSearchParams<{ tab?: string }>()
  const tab = (): SettingsTab =>
    settingsTabs.find(({ tab }) => tab === search.tab)?.tab ?? 'profile'

  // The vendored list scrolls sideways with its scrollbar hidden, so a fade
  // marks each edge that has more tabs past it, as OpenCode's tab strip does.
  let list: HTMLDivElement | undefined
  const [more, setMore] = createSignal({ start: false, end: false })
  onMount(() => {
    if (!list) return
    const box = list
    // Tab rects, not scrollWidth: the list's underline overhangs its end by
    // 8px, so it always overflows a little. Works in either direction; 1px
    // absorbs subpixel rounding.
    const measure = () => {
      const view = box.getBoundingClientRect()
      const cut = (tab: Element | null) => {
        const rect = tab?.getBoundingClientRect()
        return (
          !!rect && (rect.left < view.left - 1 || rect.right > view.right + 1)
        )
      }
      setMore({
        start: cut(box.firstElementChild),
        end: cut(box.lastElementChild),
      })
    }
    const observer = new ResizeObserver(measure)
    observer.observe(box)
    for (const child of box.children) observer.observe(child)
    box.addEventListener('scroll', measure, { passive: true })
    onCleanup(() => {
      observer.disconnect()
      box.removeEventListener('scroll', measure)
    })
  })

  return (
    <Page title='Settings'>
      <Tabs
        class='max-w-[720px]'
        variant='line'
        value={tab()}
        onChange={(value) => setSearch({ tab: value })}
      >
        <div class='relative'>
          <Tabs.List ref={(element: HTMLDivElement) => (list = element)}>
            <For each={settingsTabs}>
              {({ tab, label }) => (
                <Tabs.Trigger value={tab}>{label}</Tabs.Trigger>
              )}
            </For>
          </Tabs.List>
          <Show when={more().start}>
            <div
              aria-hidden='true'
              class='pointer-events-none absolute start-0 top-0 bottom-px w-8 bg-linear-to-r from-v2-background-bg-base rtl:bg-linear-to-l'
            />
          </Show>
          <Show when={more().end}>
            <div
              aria-hidden='true'
              class='pointer-events-none absolute end-0 top-0 bottom-px w-8 bg-linear-to-l from-v2-background-bg-base rtl:bg-linear-to-r'
            />
          </Show>
        </div>
        <Tabs.Content value='profile' class='flex flex-col gap-4 pt-4'>
          <ProfileCard />
          <SecurityCard />
        </Tabs.Content>
        <Tabs.Content value='api-keys' class='flex flex-col gap-4 pt-4'>
          <ConnectOpenCodeCard />
          <ApiKeysSection />
        </Tabs.Content>
        <Tabs.Content value='friends' class='flex flex-col gap-4 pt-4'>
          <FriendRequests />
          <FriendsList />
        </Tabs.Content>
        <Tabs.Content value='groups' class='pt-4'>
          <GroupsSection />
        </Tabs.Content>
        <Tabs.Content value='appearance' class='pt-4'>
          <Appearance />
        </Tabs.Content>
      </Tabs>
    </Page>
  )
}
