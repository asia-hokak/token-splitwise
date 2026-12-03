import { Link } from '@tanstack/react-router'
import type { components } from '@token-splitwise/sdk'
import { Copy } from 'lucide-react'
import { toast } from 'sonner'
import { useReturnFocus } from '@/hooks/use-return-focus'
import { Button } from '@/components/ui/button'
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from '@/components/ui/dialog'

type Borrowable = components['schemas']['Borrowable']

type UseDialogProps = {
  borrowable: Borrowable
  open: boolean
  onOpenChange: (open: boolean) => void
}

async function copy(id: string) {
  try {
    await navigator.clipboard.writeText(id)
    toast.success('Model id copied.')
  } catch {
    toast.error("Couldn't copy. Select the id and copy it manually.")
  }
}

// Ids and names match GET /v1/models and the plugin's /models list:
// `<share_id>/<model>`, named "<model> · <owner handle>'s <provider>".
export function UseDialog({ borrowable, open, onOpenChange }: UseDialogProps) {
  const returnFocus = useReturnFocus()
  const { provider, share } = borrowable
  if (!share) return null

  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent {...returnFocus}>
        <DialogHeader className='text-start'>
          <DialogTitle className='wrap-anywhere'>
            Use {provider.display_name} in OpenCode
          </DialogTitle>
          <DialogDescription>
            Run /models in OpenCode and pick one of these, or set the model id
            yourself. Usage counts against this share and is billed to you.
          </DialogDescription>
        </DialogHeader>
        <ul className='flex flex-col gap-3'>
          {share.terms.models.map((model) => {
            const id = `${share.id}/${model}`
            return (
              <li key={model} className='flex flex-col gap-1'>
                <p className='text-sm font-medium wrap-anywhere'>
                  {`${model} · ${share.lender.handle}'s ${provider.display_name}`}
                </p>
                <div className='flex items-center gap-2'>
                  <code className='min-w-0 flex-1 rounded-md bg-muted px-2 py-1 font-mono text-xs wrap-anywhere'>
                    {id}
                  </code>
                  <Button
                    variant='outline'
                    size='icon-sm'
                    aria-label={`Copy ${id}`}
                    onClick={() => void copy(id)}
                  >
                    <Copy aria-hidden />
                  </Button>
                </div>
              </li>
            )
          })}
        </ul>
        <DialogFooter className='sm:justify-start'>
          <p className='text-sm text-muted-foreground'>
            Not set up yet?{' '}
            <Link
              to='/settings'
              search={{ tab: 'api-keys' }}
              className='font-medium text-primary underline-offset-4 hover:underline'
            >
              Connect OpenCode in Settings
            </Link>
          </p>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  )
}
