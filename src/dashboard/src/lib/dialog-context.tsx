import { createContext, useContext, useState } from 'react'

type DialogState<D> = {
  dialog: D | null
  setDialog: (dialog: D | null) => void
}

// One page's open dialog, shared by the buttons that open it and the dialogs
// that render it. The hook throws `misuse` outside the provider.
export function createDialogContext<D>(misuse: string) {
  const Context = createContext<DialogState<D> | null>(null)

  function DialogProvider({ children }: { children: React.ReactNode }) {
    const [dialog, setDialog] = useState<D | null>(null)
    return <Context value={{ dialog, setDialog }}>{children}</Context>
  }

  function useDialog() {
    const context = useContext(Context)
    if (!context) throw new Error(misuse)
    return context
  }

  return [DialogProvider, useDialog] as const
}
