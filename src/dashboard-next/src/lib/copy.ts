import { notify } from './notify'

// label names the value in the success toast, noun in the fallback hint.
export async function copyText(text: string, label: string, noun: string) {
  try {
    await navigator.clipboard.writeText(text)
    notify({ variant: 'success', title: `${label} copied.` })
  } catch {
    notify({
      variant: 'error',
      title: `Couldn't copy. Select the ${noun} and copy it manually.`,
    })
  }
}
