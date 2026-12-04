import { plain } from './format'
import { PROVIDER_ID } from './server'
import type { ModelRef, TuiContext } from './tui'

// A model id is at most 256 characters; a catalog name adds an owner and a provider name.
const MAX_ID_CHARS = 256
const MAX_NAME_CHARS = 360

// OpenCode 2.4.1 silently runs another model when the configured one is missing from the
// catalog, which bills a different lender's share.
export function warnOnModelFallback(ctx: TuiContext): () => void {
  let configured = configuredModel(ctx)
  const warned = new Set<string>()
  try {
    const stops = [
      ctx.data.on('config.updated', () => {
        configured = configuredModel(ctx)
      }),
      ctx.data.on('session.step.started', ({ data }) => {
        void configured.then((model) => {
          try {
            const message = fallbackMessage(ctx, data.agent, model, data.model)
            if (message === undefined || warned.has(data.sessionID)) return
            warned.add(data.sessionID)
            ctx.ui.toast.show({
              title: 'Token Splitwise',
              message,
              variant: 'warning',
              sessionID: data.sessionID,
            })
          } catch {
            // A warning must never break the TUI.
          }
        })
      }),
    ]
    return () => stops.forEach((stop) => stop())
  } catch {
    // Without the data API, the commands and the notifier must still start.
    return () => {}
  }
}

function fallbackMessage(
  ctx: TuiContext,
  agent: string,
  model: ModelRef | undefined,
  used: ModelRef
): string | undefined {
  const wanted =
    ctx.data.location.agent.list()?.find((item) => item.id === agent)?.model ??
    model
  const catalog = ctx.data.location.model.list()
  if (
    wanted?.providerID !== PROVIDER_ID ||
    catalog === undefined ||
    catalog.some((item) => sameModel(item, wanted)) ||
    sameModel(used, wanted)
  )
    return undefined
  const name = plain(wanted.id, '', MAX_ID_CHARS)
  const usedName = plain(
    catalog.find((item) => sameModel(item, used))?.name,
    plain(used.id, '', MAX_ID_CHARS),
    MAX_NAME_CHARS
  )
  return `Your configured model ${name} isn't available yet; OpenCode is using ${usedName}. Pick ${name} in /models once it's ready.`
}

async function configuredModel(ctx: TuiContext): Promise<ModelRef | undefined> {
  try {
    const entries = await ctx.client.config.get()
    const model = entries
      .flatMap((entry) =>
        entry.type === 'document' && entry.info.model !== undefined
          ? [entry.info.model]
          : []
      )
      .at(-1)
    if (model === undefined) return undefined
    if (typeof model !== 'string')
      return { providerID: model.providerID, id: model.model }
    const slash = model.indexOf('/')
    return slash > 0
      ? { providerID: model.slice(0, slash), id: model.slice(slash + 1) }
      : undefined
  } catch {
    return undefined
  }
}

function sameModel(a: ModelRef, b: ModelRef): boolean {
  return a.providerID === b.providerID && a.id === b.id
}
