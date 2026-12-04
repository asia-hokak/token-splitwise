import { For, Show } from 'solid-js'
import { Icon } from '@opencode/ui/icon'
import type { components } from '@token-splitwise/sdk'
import { confirm } from '@/components/confirm'
import { DateOnly } from '@/components/date-time'
import { dotted } from '@/components/dotted'
import { showDialog } from '@/components/focus'
import { ListRow, RowList } from '@/components/list-row'
import { PagedSection } from '@/components/paged-section'
import { EmptyState } from '@/components/states'
import { providerKindLabels } from '@/lib/format'
import { notify } from '@/lib/notify'
import { Button } from '@/vendor/opencode-ui/src/actions/button/button'
import { useDialog } from '@/vendor/opencode-ui/src/context/dialog'
import { Badge } from '@/vendor/opencode-ui/src/data-display/badge/badge'
import { isPayPerUse, visibilityLabels } from './data'
import { ProviderDialog } from './provider-dialog'
import { useDeleteProvider, useProviders } from './queries'
import { Section } from './section'

type Provider = components['schemas']['Provider']

function ProviderRow(props: { provider: Provider }) {
  const dialog = useDialog()
  const remove = useDeleteProvider()
  const provider = () => props.provider
  const subscription = () => !isPayPerUse(provider().kind)
  const edit = (focusCredential = false) =>
    showDialog(dialog, () => (
      <ProviderDialog provider={provider()} focusCredential={focusCredential} />
    ))

  async function confirmDelete() {
    const { id, display_name: name } = provider()
    let result = 'removed' as 'removed' | 'gone'
    const deleted = await confirm(dialog, {
      title: `Delete ${name}?`,
      description:
        "Every share of this provider is revoked, borrowers' in-flight requests are cancelled and open share requests for it are declined. Usage already incurred stays billable.",
      confirmLabel: 'Delete provider',
      danger: true,
      onConfirm: async () => {
        result = await remove.mutateAsync(id)
      },
    })
    if (!deleted) return
    notify({
      variant: 'success',
      title:
        result === 'gone' ? `${name} was already removed.` : `${name} deleted.`,
    })
  }

  return (
    <ListRow
      title={provider().display_name}
      meta={dotted([
        providerKindLabels[provider().kind],
        provider()
          .models.map((model) => model.display_name ?? model.id)
          .join(', '),
        `Visible to ${visibilityLabels[provider().visibility]}`,
        <>
          Added <DateOnly value={provider().created_at} />
        </>,
      ])}
      status={
        <>
          <Show when={provider().subscription}>
            <Badge>Subscription</Badge>
          </Show>
          {/* A subscription's sign-in is no API key. */}
          <Show when={provider().credential_set && !subscription()}>
            <span class='inline-flex items-center gap-1.5 text-[12px] text-v2-text-text-base'>
              <Icon name='lock' class='text-v2-state-fg-success' />
              API key stored
            </span>
          </Show>
        </>
      }
      action={
        // A subscription sign-in is re-sent by the owner's OpenCode, not entered here.
        <Show when={!provider().credential_set && !subscription()}>
          <Button
            size='small'
            variant='warning'
            icon='warning'
            aria-label={`Credential missing or unreadable — re-enter it for ${provider().display_name}`}
            class='h-auto py-1 text-start whitespace-normal'
            onClick={() => edit(true)}
          >
            Credential missing or unreadable — re-enter it
          </Button>
        </Show>
      }
      menu={[
        { label: 'Edit', onSelect: () => edit() },
        {
          label: 'Delete',
          danger: true,
          onSelect: () => void confirmDelete(),
        },
      ]}
    />
  )
}

export function ProvidersSection() {
  const dialog = useDialog()
  const providers = useProviders()

  return (
    <Section
      id='providers-heading'
      title='Your providers'
      actions={
        <Button
          icon='plus'
          variant='contrast'
          onClick={() =>
            showDialog(dialog, () => <ProviderDialog provider={null} />)
          }
        >
          Add provider
        </Button>
      }
    >
      <PagedSection
        query={providers}
        loadingLabel='Loading your providers…'
        errorTitle="Couldn't load your providers."
        empty={
          <EmptyState
            icon='server'
            title='No providers yet'
            description='Add an upstream provider with your API key to start sharing it.'
          />
        }
      >
        {(items) => (
          <RowList label='Your providers'>
            <For each={items()}>
              {(provider) => <ProviderRow provider={provider} />}
            </For>
          </RowList>
        )}
      </PagedSection>
    </Section>
  )
}
