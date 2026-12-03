import { zodResolver } from '@hookform/resolvers/zod'
import { LoaderCircle } from 'lucide-react'
import { useForm } from 'react-hook-form'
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
import type { Group } from '../queries'

const formSchema = z.object({
  name: z
    .string()
    .trim()
    .min(1, 'Name is required.')
    .max(64, 'Name must be 64 characters or fewer.'),
  description: z
    .string()
    .trim()
    .max(500, 'Description must be 500 characters or fewer.'),
})
type GroupForm = z.infer<typeof formSchema>

type GroupFormDialogProps = {
  group?: Group
  onOpenChange: (open: boolean) => void
  onSubmit: (values: GroupForm) => Promise<void>
}

// Mounted only while open, so defaultValues always reflect the current group.
export function GroupFormDialog({
  group,
  onOpenChange,
  onSubmit,
}: GroupFormDialogProps) {
  const returnFocus = useReturnFocus()
  const form = useForm<GroupForm>({
    resolver: zodResolver(formSchema),
    defaultValues: {
      name: group?.name ?? '',
      description: group?.description ?? '',
    },
  })
  const pending = form.formState.isSubmitting

  return (
    <Dialog open onOpenChange={(open) => !pending && onOpenChange(open)}>
      <DialogContent {...returnFocus}>
        <DialogHeader className='text-start'>
          <DialogTitle>{group ? 'Edit group' : 'Create group'}</DialogTitle>
          <DialogDescription>
            {group
              ? 'Update the name and description members see.'
              : 'You become the owner and can add friends as members.'}
          </DialogDescription>
        </DialogHeader>
        <Form {...form}>
          <form
            id='group-form'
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
                      placeholder='Team GPU pool'
                      autoComplete='off'
                      {...field}
                    />
                  </FormControl>
                  <FormMessage />
                </FormItem>
              )}
            />
            <FormField
              control={form.control}
              name='description'
              render={({ field }) => (
                <FormItem>
                  <FormLabel>Description (optional)</FormLabel>
                  <FormControl>
                    <Input autoComplete='off' {...field} />
                  </FormControl>
                  <FormMessage />
                </FormItem>
              )}
            />
          </form>
        </Form>
        <DialogFooter>
          <Button type='submit' form='group-form' disabled={pending}>
            {pending && <LoaderCircle aria-hidden className='animate-spin' />}
            {group ? 'Save changes' : 'Create group'}
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  )
}
