import type { ApiClient } from '@token-splitwise/sdk'
import { randomUUID } from 'node:crypto'
import { borrow } from './borrow'
import { type Env, createApiClient, loadConfig, serverFetch } from './config'
import { failureMessage } from './errors'
import { isRecord, toast } from './format'
import { friends } from './friends'
import { lend } from './lend'
import { MAX_PROMPT_LENGTH, type SETTINGS_RPC } from './server'
import { SETTINGS } from './settings'
import { readSettings } from './settings-file'
import { splitwise } from './splitwise'
import type { CommandContext, Ui } from './tui'

export const MAX_FLOWS = 4
export const FLOW_IDLE_MS = 10 * 60_000

type FlowCommand =
  (typeof SETTINGS_RPC.methods.flowStart.input.properties.command.enum)[number]

export interface FlowToast {
  readonly title: string
  readonly message: string
  readonly variant: 'info' | 'success' | 'warning' | 'error'
}

/** One dialog for the window. Select options travel as titles only; their values stay here. */
export type Step =
  | {
      readonly kind: 'select'
      readonly title: string
      readonly placeholder?: string
      readonly current?: number
      readonly options: readonly {
        readonly title: string
        readonly description?: string
        readonly group?: string
      }[]
    }
  | {
      readonly kind: 'confirm'
      readonly title: string
      readonly message: string
      readonly confirm?: string
      readonly cancel?: string
    }
  | {
      readonly kind: 'prompt'
      readonly title: string
      readonly description?: string
      readonly placeholder?: string
      readonly value?: string
    }
  | { readonly kind: 'alert'; readonly title: string; readonly message: string }

export type FlowReply =
  | {
      readonly flow: string
      readonly seq: number
      readonly step: Step
      readonly toasts: readonly FlowToast[]
    }
  | { readonly done: true; readonly toasts: readonly FlowToast[] }

const IN_TUI = 'Set it up in the OpenCode TUI: /splitwise → Settings.'
const SETTINGS_IN_TUI =
  'Settings are in the OpenCode TUI: /splitwise → Settings.'
const NO_SESSION = 'Token Splitwise has no session token yet.'
const GONE =
  'That Token Splitwise dialog was closed or timed out. Run the command again.'
const TOO_MANY =
  'Too many Token Splitwise dialogs are open. Close one and try again.'
const DETAIL_SEPARATOR = ' · '

// Rejects the open dialog of a cancelled or expired flow, so the flow unwinds; never shown.
const CLOSED = new Error('flow closed')
const TUI_ONLY = new Error('only the TUI has this')

type Run = (
  ui: Ui,
  client: ApiClient,
  context: CommandContext
) => Promise<unknown>

const COMMANDS: Record<FlowCommand, Run> = {
  borrow: (ui, client) => borrow(ui, client),
  lend: (ui, client, context) => lend(ui, client, context),
  splitwise: async (ui, client) => {
    if ((await splitwise(ui, client)) === SETTINGS)
      toast(ui, SETTINGS_IN_TUI, 'info')
  },
  friends: (ui, client) => friends(ui, client),
}

// The server half has neither OpenCode's credential list nor TUI storage, so Lend's "Share a
// provider from OpenCode" ends with its own error toast here.
const tuiOnly = async (): Promise<never> => {
  throw TUI_ONLY
}
const NO_TUI: Pick<CommandContext, 'opencode' | 'storage'> = {
  opencode: {
    config: { get: tuiOnly },
    credential: { list: tuiOnly },
    provider: { list: tuiOnly },
    model: { list: tuiOnly },
    rpc: () => {
      throw TUI_ONLY
    },
  },
  storage: {
    store: () => {
      throw TUI_ONLY
    },
  },
}

interface Pending {
  readonly read: (answer: unknown) => { readonly value: unknown } | undefined
  readonly resolve: (value: unknown) => void
  readonly reject: (reason: unknown) => void
}

interface Flow {
  readonly id: string
  seq: number
  closed: boolean
  readonly toasts: FlowToast[]
  pending?: Pending
  wake?: (reply: FlowReply) => void
  timer?: ReturnType<typeof setTimeout>
}

export interface Flows {
  start(input: unknown): Promise<FlowReply>
  answer(input: unknown): Promise<FlowReply>
  cancel(input: unknown): Promise<Record<string, never>>
  close(): void
}

/**
 * Runs the TUI's flows unchanged for the desktop window: each dialog becomes a Step the window
 * answers by seq, and the session token, the API key and every option value stay in this process.
 */
export function createFlows(
  options: Readonly<Record<string, unknown>>,
  env: Env,
  fetchImpl: typeof fetch,
  {
    idleMs = FLOW_IDLE_MS,
    maxFlows = MAX_FLOWS,
    onEnd = () => {},
  }: { idleMs?: number; maxFlows?: number; onEnd?: () => void } = {}
): Flows {
  const live = new Map<string, Flow>()

  const settle = (flow: Flow, reply: FlowReply) => {
    const wake = flow.wake
    flow.wake = undefined
    wake?.(reply)
  }
  const nextReply = (flow: Flow) =>
    new Promise<FlowReply>((resolve) => (flow.wake = resolve))
  const end = (flow: Flow) => {
    flow.closed = true
    live.delete(flow.id)
    clearTimeout(flow.timer)
    const pending = flow.pending
    flow.pending = undefined
    pending?.reject(CLOSED)
    settle(flow, { done: true, toasts: flow.toasts.splice(0) })
  }

  const ask = <Value>(
    flow: Flow,
    step: Step,
    read: (answer: unknown) => { readonly value: Value } | undefined
  ) =>
    new Promise<Value>((resolve, reject) => {
      if (flow.closed) return reject(CLOSED)
      flow.seq += 1
      flow.pending = {
        read,
        resolve: (value) => resolve(value as Value),
        reject,
      }
      flow.timer = setTimeout(() => end(flow), idleMs)
      settle(flow, {
        flow: flow.id,
        seq: flow.seq,
        step,
        toasts: flow.toasts.splice(0),
      })
    })

  const uiFor = (flow: Flow): Ui => ({
    dialog: {
      set: () => {},
      alert: ({ title, message }) =>
        ask(flow, { kind: 'alert', title, message }, (answer) =>
          answer === null ? { value: undefined } : undefined
        ),
      confirm: ({ title, message, label }) =>
        ask(
          flow,
          compact({
            kind: 'confirm',
            title,
            message,
            confirm: label?.confirm,
            cancel: label?.cancel,
          }),
          (answer) =>
            typeof answer === 'boolean' ? { value: answer } : undefined
        ),
      prompt: ({ title, description, placeholder, value }) =>
        ask(
          flow,
          compact({ kind: 'prompt', title, description, placeholder, value }),
          (answer) =>
            answer === null
              ? { value: undefined }
              : typeof answer === 'string' && answer.length <= MAX_PROMPT_LENGTH
                ? { value: answer }
                : undefined
        ),
      select: ({ title, placeholder, options, current }) => {
        const at =
          current === undefined
            ? -1
            : options.findIndex((option) => option.value === current)
        return ask(
          flow,
          compact({
            kind: 'select',
            title,
            placeholder,
            current: at === -1 ? undefined : at,
            options: options.map((option) =>
              compact({
                title: option.title,
                description:
                  [option.description, option.footer]
                    .filter((part) => part !== undefined && part !== '')
                    .join(DETAIL_SEPARATOR) || undefined,
                group: option.category,
              })
            ),
          }),
          (answer) => {
            if (answer === null) return { value: undefined }
            const option =
              Number.isInteger(answer) && typeof answer === 'number'
                ? options[answer]
                : undefined
            return option === undefined ? undefined : { value: option.value }
          }
        )
      },
    },
    toast: {
      show: ({ title, message, variant }) =>
        void flow.toasts.push({
          title: title ?? 'Token Splitwise',
          message,
          variant: variant ?? 'info',
        }),
    },
  })

  const run = async (flow: Flow, command: FlowCommand) => {
    const ui = uiFor(flow)
    const { settings, problem } = readSettings(env)
    const loaded = loadConfig(options, env, settings)
    const notes = [
      problem,
      loaded.status === 'configured' ? loaded.notice : undefined,
    ].flatMap((note) => (note === undefined ? [] : [`${note}.`]))
    if (notes.length > 0) toast(ui, notes.join(' '), 'warning')
    if (loaded.status === 'not_configured')
      return toast(
        ui,
        `Token Splitwise is not set up: ${loaded.reason}. ${IN_TUI}`,
        'warning'
      )
    const { config } = loaded
    if (config.sessionToken === undefined)
      return toast(ui, `${NO_SESSION} ${IN_TUI}`, 'warning')
    const guarded = async (input: RequestInfo | URL, init?: RequestInit) => {
      if (flow.closed) throw CLOSED
      return fetchImpl(input, init)
    }
    const client = createApiClient(
      config,
      serverFetch(config.apiBaseUrl, guarded as unknown as typeof fetch)
    )
    await COMMANDS[command](ui, client, {
      origin: new URL(config.apiBaseUrl).origin,
      owner: '',
      ...NO_TUI,
    })
  }

  return {
    async start(input) {
      const command = isRecord(input) ? input.command : undefined
      if (typeof command !== 'string' || !Object.hasOwn(COMMANDS, command))
        throw new Error('flow command refused')
      if (live.size >= maxFlows)
        return { done: true, toasts: [notice(TOO_MANY)] }
      const flow: Flow = { id: randomUUID(), seq: 0, closed: false, toasts: [] }
      live.set(flow.id, flow)
      const reply = nextReply(flow)
      run(flow, command as FlowCommand)
        .catch((error: unknown) => {
          if (!flow.closed)
            flow.toasts.push({
              title: 'Token Splitwise',
              message: failureMessage(error),
              variant: 'error',
            })
        })
        .finally(() => {
          end(flow)
          onEnd()
        })
      return reply
    },

    async answer(input) {
      if (!isRecord(input) || typeof input.flow !== 'string')
        throw new Error('flow answer refused')
      const flow = live.get(input.flow)
      if (flow === undefined) return { done: true, toasts: [notice(GONE)] }
      const pending = flow.pending
      const read =
        input.seq === flow.seq ? pending?.read(input.answer) : undefined
      if (pending === undefined || read === undefined)
        throw new Error('flow answer refused')
      flow.pending = undefined
      clearTimeout(flow.timer)
      const reply = nextReply(flow)
      pending.resolve(read.value)
      return reply
    },

    async cancel(input) {
      const flow =
        isRecord(input) && typeof input.flow === 'string'
          ? live.get(input.flow)
          : undefined
      if (flow !== undefined) end(flow)
      return {}
    },

    close() {
      for (const flow of [...live.values()]) end(flow)
    },
  }
}

function notice(message: string): FlowToast {
  return { title: 'Token Splitwise', message, variant: 'warning' }
}

// The RPC output is JSON: an undefined field must be absent, not present.
function compact<Value extends object>(value: Value): Value {
  return Object.fromEntries(
    Object.entries(value).filter(([, field]) => field !== undefined)
  ) as Value
}
