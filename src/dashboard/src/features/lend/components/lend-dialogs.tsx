import { lazy } from 'react'
import { toast } from 'sonner'
import { ConfirmDialog } from '@/components/confirm-dialog'
import { ShareTermsSummary } from '@/components/share-terms'
import {
  useAcceptRequest,
  useChangeShareState,
  useDeclineRequest,
  useDeleteProvider,
  useProviderIndex,
} from '../api'
import { useLend } from './lend-provider'

const CounterDialog = lazy(() =>
  import('./counter-dialog').then((m) => ({ default: m.CounterDialog }))
)
const ProviderDialog = lazy(() =>
  import('./provider-dialog').then((m) => ({ default: m.ProviderDialog }))
)
const ShareDialog = lazy(() =>
  import('./share-dialog').then((m) => ({ default: m.ShareDialog }))
)

export function LendDialogs() {
  const { dialog, setDialog } = useLend()
  const providers = useProviderIndex()
  const deleteProvider = useDeleteProvider()
  const changeState = useChangeShareState()
  const accept = useAcceptRequest()
  const decline = useDeclineRequest()
  const close = (open: boolean) => {
    if (!open) setDialog(null)
  }

  switch (dialog?.type) {
    case undefined:
      return null
    case 'provider-create':
      return <ProviderDialog provider={null} onOpenChange={close} />
    case 'provider-edit':
      return (
        <ProviderDialog
          provider={dialog.provider}
          focusCredential={dialog.focus === 'credential'}
          onOpenChange={close}
        />
      )
    case 'provider-delete': {
      const name = dialog.provider.display_name
      return (
        <ConfirmDialog
          open
          onOpenChange={close}
          destructive
          title={`Delete ${name}?`}
          description="Every share of this provider is revoked, borrowers' in-flight requests are cancelled and open share requests for it are declined. Usage already incurred stays billable."
          confirmLabel='Delete provider'
          onConfirm={async () => {
            const result = await deleteProvider.mutateAsync(dialog.provider.id)
            toast.success(
              result === 'gone'
                ? `${name} was already removed.`
                : `${name} deleted.`
            )
          }}
        />
      )
    }
    case 'share-create':
      return <ShareDialog share={null} onOpenChange={close} />
    case 'share-edit':
      return <ShareDialog share={dialog.share} onOpenChange={close} />
    case 'share-revoke': {
      const { share } = dialog
      const grantee = share.grantee.display_name ?? 'this grantee'
      return (
        <ConfirmDialog
          open
          onOpenChange={close}
          destructive
          title={`Revoke ${grantee}'s access to ${share.provider.display_name}?`}
          description='Revoking is permanent and cancels their active requests. Usage already incurred stays billable.'
          confirmLabel='Revoke share'
          onConfirm={async () => {
            await changeState.mutateAsync({
              shareId: share.id,
              action: 'revoke',
            })
            toast.success(`Share with ${grantee} revoked.`)
          }}
        />
      )
    }
    case 'request-accept': {
      const { request } = dialog
      const providerName =
        providers.get(request.provider_id)?.display_name ?? 'your provider'
      const { group } = request
      return (
        <ConfirmDialog
          open
          onOpenChange={close}
          title={`Accept ${request.requester.display_name}'s request for ${providerName}?`}
          description={
            group
              ? `Access starts now on these terms. The share goes to the whole group ${group.name}: every member can use ${providerName}, not only ${request.requester.display_name}.`
              : 'Access starts now on these terms.'
          }
          confirmLabel='Accept request'
          onConfirm={async () => {
            await accept.mutateAsync(request.id)
            toast.success(
              group
                ? `Every member of ${group.name} can now use ${providerName}.`
                : `${request.requester.display_name} can now use ${providerName}.`
            )
          }}
        >
          <ShareTermsSummary terms={request.terms} />
        </ConfirmDialog>
      )
    }
    case 'request-decline': {
      const { request } = dialog
      const providerName =
        providers.get(request.provider_id)?.display_name ?? 'your provider'
      return (
        <ConfirmDialog
          open
          onOpenChange={close}
          destructive
          title={`Decline ${request.requester.display_name}'s request for ${providerName}?`}
          description='They are notified and can send a new request later.'
          confirmLabel='Decline request'
          onConfirm={async () => {
            await decline.mutateAsync(request.id)
            toast.success('Request declined.')
          }}
        />
      )
    }
    case 'request-counter': {
      const { request } = dialog
      const provider = providers.get(request.provider_id)
      return (
        <CounterDialog
          request={request}
          providerName={provider?.display_name ?? 'your provider'}
          models={
            provider?.models ?? request.terms.models.map((id) => ({ id }))
          }
          onOpenChange={close}
        />
      )
    }
  }
}
