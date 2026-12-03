import { loadConfig } from './config'
import { type Toast, startNotifier } from './notifier'
import { PROVIDER_ID } from './server'

// Hand-typed slice of the @opencode/plugin 2.4.1 TUI Context (ui.toast, storage.store).
export interface TuiContext {
  readonly options: Readonly<Record<string, unknown>>
  readonly ui: { readonly toast: { show(options: Toast): void } }
  readonly storage: {
    store<Value extends object>(
      key: string,
      options: { readonly initial: Value }
    ): readonly [Value, (mutation: (draft: Value) => void) => Promise<void>]
  }
}

interface Saved {
  lastEventId?: string
}

export default {
  id: PROVIDER_ID,
  setup(ctx: TuiContext) {
    const loaded = loadConfig(ctx.options)
    if (loaded.status === 'not_configured') return
    const [saved, save] = ctx.storage.store<Saved>('notifier', { initial: {} })
    const controller = new AbortController()
    const stopped = startNotifier({
      config: loaded.config,
      signal: controller.signal,
      toast: (toast) => ctx.ui.toast.show(toast),
      lastEventId: saved.lastEventId,
      saveLastEventId: (id) =>
        save((draft) => {
          draft.lastEventId = id
        }),
    })
    return () => {
      controller.abort()
      return stopped
    }
  },
}
