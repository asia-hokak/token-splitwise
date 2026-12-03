import { toast } from 'sonner'

// label names the value in the success toast, noun in the fallback hint.
export async function copyText(text: string, label: string, noun: string) {
  try {
    await navigator.clipboard.writeText(text)
    toast.success(`${label} copied.`)
  } catch {
    toast.error(`Couldn't copy. Select the ${noun} and copy it manually.`)
  }
}
