import type { ApiClient } from '@token-splitwise/sdk'
import { randomUUID } from 'node:crypto'
import { borrow } from './borrow'
import { type Env, createApiClient, loadConfig, serverFetch } from './config'
import { MAX_PROMPT_LENGTH, type SETTINGS_RPC } from './constants'
import { failureMessage } from './errors'
import { isRecord, toast } from './format'
import { friends } from './friends'
import { lend } from './lend'
import { SETTINGS } from './settings'
import { readSettings } from './settings-file'
import { splitwise } from './splitwise'
import type { Ui } from './tui'

export const MAX_FLOWS = 4
export const FLOW_IDLE_MS = 10 * 60_000

// OpenCode 2.4.1 runs the server half's setup once per location, each from a fresh module
// instance, so the cap counts every flow in the process on globalThis.
const EVERY_FLOW = Symbol.for('token-splitwise.gui-flows')
const everyFlow = ((globalThis as { [EVERY_FLOW]?: Set<object> })[
  EVERY_FLOW
] ??= new Set())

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
      readonly danger?: true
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
const STOPPED = 'Token Splitwise stopped. Run the command again.'
const DETAIL_SEPARATOR = ' · '

/** A malformed or out-of-turn request from the window; its message never repeats the request. */
export class FlowRefused extends Error {
  constructor() {
    super('Token Splitwise refused that request.')
  }
}

// Rejects the open dialog and aborts the reads of a cancelled or expired flow, so the flow
// unwinds; never shown. A write already sent runs to its result toast.
const CLOSED = new Error('flow closed')

type Run = (
  ui: Ui,
  client: ApiClient,
  reloadModels: () => void
) => Promise<unknown>

const COMMANDS: Record<FlowCommand, Run> = {
  borrow: (ui, client, reloadModels) => borrow(ui, client, { reloadModels }),
  lend: (ui, client) => lend(ui, client),
  splitwise: async (ui, client) => {
    if ((await splitwise(ui, client)) === SETTINGS)
      toast(ui, SETTINGS_IN_TUI, 'info')
  },
  friends: (ui, client) => friends(ui, client),
}

interface Pending {
  readonly read: (answer: unknown) => { readonly value: unknown } | undefined
  readonly resolve: (value: unknown) => void
  readonly reject: (reason: unknown) => void
}

interface Flow {
  readonly id: string
  seq: number
  readonly stop: AbortController
  readonly toasts: FlowToast[]
  pending?: Pending
  wake?: (reply: FlowReply) => void
  timer?: ReturnType<typeof setTimeout>
}

export interface Flows {
  /** `signal` is the RPC call's: it aborts when the window goes away, which ends the flow. */
  start(input: unknown, signal?: AbortSignal): Promise<FlowReply>
  answer(input: unknown, signal?: AbortSignal): Promise<FlowReply>
  cancel(input: unknown): Promise<Record<string, never>>
  close(): void
}

/**
 * Runs the TUI's flows unchanged for the desktop window: each dialog becomes a Step the window
 * answers by seq, and the session token, the API key and every option value stay in this process.
 * A toast raised after its flow ended, such as the result of a write still in flight, goes to
 * `onLateToast`.
 */
export function createFlows(
  options: Readonly<Record<string, unknown>>,
  env: Env,
  fetchImpl: typeof fetch,
  {
    idleMs = FLOW_IDLE_MS,
    maxFlows = MAX_FLOWS,
    onEnd = () => {},
    onLateToast = () => {},
    reloadModels = () => {},
  }: {
    idleMs?: number
    maxFlows?: number
    onEnd?: () => void
    onLateToast?: (toast: FlowToast) => void
    reloadModels?: () => void
  } = {}
): Flows {
  const live = new Map<string, Flow>()
  let stopped = false

  const settle = (flow: Flow, reply: FlowReply) => {
    const wake = flow.wake
    flow.wake = undefined
    wake?.(reply)
  }
  const nextReply = (flow: Flow) =>
    new Promise<FlowReply>((resolve) => (flow.wake = resolve))
  const end = (flow: Flow) => {
    flow.stop.abort(CLOSED)
    live.delete(flow.id)
    everyFlow.delete(flow)
    clearTimeout(flow.timer)
    const pending = flow.pending
    flow.pending = undefined
    pending?.reject(CLOSED)
    settle(flow, { done: true, toasts: flow.toasts.splice(0) })
  }
  const raise = (flow: Flow, toast: FlowToast) =>
    flow.stop.signal.aborted ? onLateToast(toast) : void flow.toasts.push(toast)
  const until = async (
    flow: Flow,
    reply: Promise<FlowReply>,
    signal: AbortSignal | undefined
  ) => {
    const leave = () => end(flow)
    signal?.addEventListener('abort', leave)
    if (signal?.aborted) leave()
    try {
      return await reply
    } finally {
      signal?.removeEventListener('abort', leave)
    }
  }

  const ask = <Value>(
    flow: Flow,
    step: Step,
    read: (answer: unknown) => { readonly value: Value } | undefined
  ) =>
    new Promise<Value>((resolve, reject) => {
      if (flow.stop.signal.aborted) return reject(CLOSED)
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
      confirm: ({ title, message, label, danger }) =>
        ask(
          flow,
          compact({
            kind: 'confirm',
            title,
            message,
            confirm: label?.confirm,
            cancel: label?.cancel,
            danger: danger === true || undefined,
          }),
          (answer) =>
            typeof answer === 'boolean' ? { value: answer } : undefined
        ),
      prompt: ({ title, description, placeholder, value }) =>
        ask(
          flow,
          compact({ kind: 'prompt', title, description, placeholder, value }),
          // Counted in code points, as the RPC schema's maxLength counts.
          (answer) =>
            answer === null
              ? { value: undefined }
              : typeof answer === 'string' &&
                  [...answer].length <= MAX_PROMPT_LENGTH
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
        raise(flow, {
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
    const abortable = (input: RequestInfo | URL, init?: RequestInit) =>
      fetchImpl(
        input,
        isRead(input, init)
          ? {
              ...init,
              signal: init?.signal
                ? AbortSignal.any([init.signal, flow.stop.signal])
                : flow.stop.signal,
            }
          : init
      )
    const send = serverFetch(
      config.apiBaseUrl,
      abortable as unknown as typeof fetch
    )
    // serverFetch reports the abort as an unreachable server; it is only the flow ending. A write
    // is never aborted, so its failure is real and reaches the user.
    const guarded = async (input: RequestInfo | URL, init?: RequestInit) => {
      if (flow.stop.signal.aborted) throw CLOSED
      return send(input, init).catch((error: unknown) => {
        throw flow.stop.signal.aborted && isRead(input, init) ? CLOSED : error
      })
    }
    const client = createApiClient(config, guarded as unknown as typeof fetch)
    await COMMANDS[command](ui, client, reloadModels)
  }

  return {
    async start(input, signal) {
      const command = isRecord(input) ? input.command : undefined
      if (typeof command !== 'string' || !Object.hasOwn(COMMANDS, command))
        throw new FlowRefused()
      if (stopped) return { done: true, toasts: [notice(STOPPED)] }
      if (everyFlow.size >= maxFlows)
        return { done: true, toasts: [notice(TOO_MANY)] }
      const flow: Flow = {
        id: randomUUID(),
        seq: 0,
        stop: new AbortController(),
        toasts: [],
      }
      live.set(flow.id, flow)
      everyFlow.add(flow)
      // So a share that just became usable is listed by the time the user looks for it.
      if (command === 'borrow') reloadModels()
      const reply = nextReply(flow)
      run(flow, command as FlowCommand)
        .catch((error: unknown) => {
          if (error !== CLOSED)
            raise(flow, {
              title: 'Token Splitwise',
              message: failureMessage(error),
              variant: 'error',
            })
        })
        .finally(() => {
          end(flow)
          onEnd()
        })
      return until(flow, reply, signal)
    },

    async answer(input, signal) {
      if (!isRecord(input) || typeof input.flow !== 'string')
        throw new FlowRefused()
      const flow = live.get(input.flow)
      if (flow === undefined) return { done: true, toasts: [notice(GONE)] }
      const pending = flow.pending
      const read =
        input.seq === flow.seq ? pending?.read(input.answer) : undefined
      if (pending === undefined || read === undefined) throw new FlowRefused()
      flow.pending = undefined
      clearTimeout(flow.timer)
      const reply = nextReply(flow)
      pending.resolve(read.value)
      return until(flow, reply, signal)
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
      stopped = true
      for (const flow of [...live.values()]) end(flow)
    },
  }
}

// openapi-fetch passes a Request, so the method is on it rather than on init.
function isRead(input: RequestInfo | URL, init?: RequestInit): boolean {
  const method =
    init?.method ?? (input instanceof Request ? input.method : 'GET')
  return ['GET', 'HEAD'].includes(method.toUpperCase())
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
