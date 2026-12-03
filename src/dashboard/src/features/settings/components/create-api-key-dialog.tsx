import { zodResolver } from '@hookform/resolvers/zod'
import { Copy, LoaderCircle, TriangleAlert } from 'lucide-react'
import { useForm } from 'react-hook-form'
import { toast } from 'sonner'
import { isStatus } from '@/lib/api'
import { z } from '@/lib/zod'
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
import {
  Form,
  FormControl,
  FormField,
  FormItem,
  FormLabel,
  FormMessage,
} from '@/components/ui/form'
import { Input } from '@/components/ui/input'
import { Label } from '@/components/ui/label'
import { useCreateApiKey } from '../queries'
import { describeError } from '../utils'

const formSchema = z.object({
  name: z
    .string()
    .trim()
    .min(1, 'Name is required.')
    .max(64, 'Name must be 64 characters or fewer.'),
})
type ApiKeyForm = z.infer<typeof formSchema>

type CreateApiKeyDialogProps = {
  open: boolean
  onOpenChange: (open: boolean) => void
}

export function CreateApiKeyDialog({
  open,
  onOpenChange,
}: CreateApiKeyDialogProps) {
  const returnFocus = useReturnFocus()
  const createKey = useCreateApiKey()
  const form = useForm<ApiKeyForm>({
    resolver: zodResolver(formSchema),
    defaultValues: { name: '' },
  })
  const secret = createKey.data?.secret

  const handleOpenChange = (next: boolean) => {
    if (!next) {
      if (createKey.isPending) return
      createKey.reset()
      form.reset()
    }
    onOpenChange(next)
  }

  const onSubmit = async ({ name }: ApiKeyForm) => {
    try {
      await createKey.mutateAsync(name)
      toast.success(`API key "${name}" created.`)
    } catch (error) {
      toast.error(
        isStatus(error, 409) && error.code === 'conflict'
          ? 'You can have at most 25 API keys. Revoke one to create another.'
          : describeError(error)
      )
    }
  }

  const copySecret = async () => {
    if (!secret) return
    try {
      await navigator.clipboard.writeText(secret)
      toast.success('API key copied.')
    } catch {
      toast.error("Couldn't copy. Select the key and copy it manually.")
    }
  }

  return (
    <Dialog open={open} onOpenChange={handleOpenChange}>
      <DialogContent
        {...returnFocus}
        onInteractOutside={(event) => {
          if (secret) event.preventDefault()
        }}
        onEscapeKeyDown={(event) => {
          if (secret) event.preventDefault()
        }}
      >
        {secret ? (
          <>
            <DialogHeader className='text-start'>
              <DialogTitle>Copy your API key</DialogTitle>
              <DialogDescription>
                Paste it into the OpenCode plugin configuration.
              </DialogDescription>
            </DialogHeader>
            <p
              role='alert'
              className='flex items-start gap-2 rounded-md border border-warning p-3 text-sm'
            >
              <TriangleAlert
                aria-hidden
                className='mt-0.5 size-4 shrink-0 text-warning'
              />
              You won't see this key again. Copy it now and store it somewhere
              safe.
            </p>
            <div className='grid gap-2'>
              <Label htmlFor='new-api-key'>API key</Label>
              <div className='flex gap-2'>
                <Input
                  id='new-api-key'
                  readOnly
                  value={secret}
                  autoComplete='off'
                  spellCheck={false}
                  className='font-mono'
                  onFocus={(event) => event.currentTarget.select()}
                />
                <Button
                  autoFocus
                  variant='outline'
                  size='icon'
                  aria-label='Copy API key'
                  onClick={() => void copySecret()}
                >
                  <Copy aria-hidden />
                </Button>
              </div>
            </div>
            <DialogFooter>
              <Button onClick={() => handleOpenChange(false)}>Done</Button>
            </DialogFooter>
          </>
        ) : (
          <>
            <DialogHeader className='text-start'>
              <DialogTitle>Create API key</DialogTitle>
              <DialogDescription>
                The OpenCode plugin uses this key to reach the proxy.
              </DialogDescription>
            </DialogHeader>
            <Form {...form}>
              <form
                id='create-api-key-form'
                onSubmit={form.handleSubmit(onSubmit)}
                className='space-y-4'
              >
                <FormField
                  control={form.control}
                  name='name'
                  render={({ field }) => (
                    <FormItem>
                      <FormLabel>Name</FormLabel>
                      <FormControl>
                        <Input
                          placeholder='Laptop'
                          autoComplete='off'
                          {...field}
                        />
                      </FormControl>
                      <FormMessage />
                    </FormItem>
                  )}
                />
              </form>
            </Form>
            <DialogFooter>
              <Button
                type='submit'
                form='create-api-key-form'
                disabled={createKey.isPending}
              >
                {createKey.isPending && (
                  <LoaderCircle aria-hidden className='animate-spin' />
                )}
                Create key
              </Button>
            </DialogFooter>
          </>
        )}
      </DialogContent>
    </Dialog>
  )
}
