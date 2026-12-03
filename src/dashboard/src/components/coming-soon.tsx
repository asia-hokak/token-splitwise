import { Construction } from 'lucide-react'

export function ComingSoon() {
  return (
    <div className='flex flex-1 flex-col items-center justify-center gap-2 rounded-lg border border-dashed p-8 text-center'>
      <Construction className='size-8 text-muted-foreground' aria-hidden />
      <p className='font-medium'>Not implemented yet</p>
      <p className='text-sm text-muted-foreground'>
        This page is a placeholder until the feature ships.
      </p>
    </div>
  )
}
