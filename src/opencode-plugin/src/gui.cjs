'use strict'

// Plain CommonJS: OpenCode 2.4 evaluates this file as is, with no build step. The session
// token stays in the server half (theme-sync.ts, gui-feed.ts); the API key reaches this window
// in OpenCode's provider settings.
let Command
let solid
try {
  ;({ Command } = require('@opencode/plugin/gui'))
  solid = require('solid-js')
} catch {
  // A host without the GUI SDK gets no command; toasts and the theme still work.
}
const RPC = {
  id: 'token-splitwise',
  methods: {
    theme: {},
    toasts: {},
    dashboard: {},
    flowStart: {},
    flowAnswer: {},
    flowCancel: {},
  },
  events: {},
}
const TITLE = 'Token Splitwise'
const TOAST_EVENT = 'rpc.token-splitwise.toast'
// What OpenCode 2.4's desktop app shows while no theme is saved.
const DEFAULT_THEME = 'oc-2'
// The server half skips a body it already saved, so a resend costs no PUT; it retries a PUT that
// failed and picks up a session token saved after the window opened.
const RESEND_MS = 30_000
// OpenCode serves RPC before the server half has registered it, so a first report can fail.
const FIRST_RETRY_MS = 2_000
const RETRY_MS = 5_000

function show(ctx, toast) {
  try {
    ctx.toast.show({
      title: toast.title,
      description: toast.message,
      ...(toast.variant === 'warning' && { icon: 'warning' }),
      ...((toast.variant === 'success' || toast.variant === 'error') && {
        variant: toast.variant,
      }),
    })
    if (typeof toast.notify === 'string')
      ctx.attention
        .notify({
          title: toast.title,
          message: toast.message,
          id: `token-splitwise.${toast.notify}`,
        })
        .catch(() => {})
  } catch {
    // A window without toasts or attention shows nothing.
  }
}

const NO_SERVER =
  'No server URL is set. Set one with /splitwise → Settings in the TUI, or see docs/install.md.'
const UNREACHABLE =
  "Couldn't get the dashboard address from OpenCode. Try again in a moment."

async function openDashboard(ctx) {
  let message = UNREACHABLE
  try {
    const answer = await ctx.client.rpc(RPC).dashboard({})
    if (typeof answer?.url === 'string') {
      ctx.system.openExternal(answer.url)
      return
    }
    message = NO_SERVER
  } catch {
    // Reported below.
  }
  show(ctx, { title: TITLE, message, variant: 'warning' })
}

const isToast = (value) =>
  typeof value === 'object' &&
  value !== null &&
  Number.isSafeInteger(value.seq) &&
  typeof value.title === 'string' &&
  typeof value.message === 'string'

// RPC events are not replayed, so every (re)connect first reads what the server half queued.
async function followToasts(ctx, signal) {
  let after
  while (!signal.aborted) {
    try {
      const events = ctx.client.event.subscribe({
        types: [TOAST_EVENT],
        signal,
      })
      for await (const event of events) {
        if (event.type === 'server.connected') {
          const answer = await ctx.client
            .rpc(RPC)
            .toasts(after === undefined ? {} : { after })
          answer.toasts.filter(isToast).forEach((toast) => show(ctx, toast))
          if (Number.isSafeInteger(answer.seq)) after = answer.seq
        } else if (
          after !== undefined &&
          isToast(event.data) &&
          event.data.seq > after
        ) {
          after = event.data.seq
          show(ctx, event.data)
        }
      }
    } catch {
      // The server restarted or is unreachable: subscribe again with its new client.
    }
    await new Promise((resolve) => setTimeout(resolve, RETRY_MS))
  }
}

// The TUI's commands, run by the server half (gui-flows.ts); this window only shows their dialogs.
const FLOW_COMMANDS = [
  ['borrow', 'Borrow: providers shared with you', 'models use'],
  ['lend', 'Lend: share your providers', 'share limit'],
  ['splitwise', 'Splitwise: balances, expenses and settle up', 'balance'],
  ['friends', 'Friends: requests, friends and groups', 'group request'],
]
const BUSY = 'A Token Splitwise dialog is already open.'
const STOPPED = 'The Token Splitwise dialog stopped. Run the command again.'
const REFUSED =
  "Token Splitwise couldn't use that answer. Run the command again."
// MAX_PROMPT_LENGTH of constants.ts, in code points as the RPC schema counts. The host's TextInput
// takes no maxlength, so a longer value marks the field invalid and is never sent.
const MAX_PROMPT_LENGTH = 1000

const isFlowToast = (value) =>
  typeof value === 'object' &&
  value !== null &&
  typeof value.title === 'string' &&
  typeof value.message === 'string'

const isStep = (reply) =>
  typeof reply?.flow === 'string' &&
  Number.isSafeInteger(reply.seq) &&
  typeof reply.step === 'object' &&
  reply.step !== null

// The host's prompt can't submit a blank field, and its alert collapses newlines, so both are
// this one dialog. It answers null when closed in any way, which disposes what render registered.
function textDialog(ctx, step) {
  const { createComponent, createSignal, onCleanup } = solid
  const { Dialog, TextInput, Button } = ctx.ui
  return new Promise((resolve) => {
    ctx.dialogs.open((dialog) => {
      onCleanup(() => resolve(null))
      const answer = (value) => {
        resolve(value)
        dialog.close()
      }
      const [value, setValue] = createSignal(step.value ?? '')
      const tooLong = () => [...value()].length > MAX_PROMPT_LENGTH
      const submit = () => {
        if (!tooLong()) answer(value())
      }
      const button = (label, variant, run, autofocus) =>
        createComponent(Button, {
          variant,
          onClick: run,
          autofocus,
          children: label,
        })
      if (step.kind === 'alert')
        return createComponent(Dialog, {
          title: step.title,
          get children() {
            // A text node, never markup: names in it come from other users.
            const text = document.createElement('p')
            Object.assign(text.style, {
              whiteSpace: 'pre-wrap',
              userSelect: 'text',
            })
            text.textContent = step.message
            return text
          },
          get footer() {
            return [button('OK', 'contrast', () => answer(null), true)]
          },
        })
      return createComponent(Dialog, {
        title: step.title,
        description: step.description,
        get children() {
          return createComponent(TextInput, {
            get value() {
              return value()
            },
            onInput: setValue,
            onSubmit: submit,
            get invalid() {
              return tooLong()
            },
            label: step.title,
            placeholder: step.placeholder,
            size: 'large',
            autofocus: true,
            // The host prompt's own classes, so the app's stylesheet has them.
            class: '!w-full self-stretch',
          })
        },
        get footer() {
          return [
            button('Cancel', 'ghost', () => answer(null)),
            createComponent(Button, {
              variant: 'contrast',
              onClick: submit,
              get disabled() {
                return tooLong()
              },
              children: 'Submit',
            }),
          ]
        },
      })
    })
  })
}

async function ask(ctx, step) {
  switch (step.kind) {
    case 'select': {
      const picked = await ctx.dialogs.select({
        title: step.title,
        placeholder: step.placeholder,
        current: step.current,
        options: step.options.map((option, index) => ({
          title: option.title,
          value: index,
          description: option.description,
          group: option.group,
        })),
      })
      return picked === undefined ? null : picked
    }
    case 'confirm':
      return (
        (await ctx.dialogs.confirm({
          title: step.title,
          description: step.message,
          confirm: step.confirm,
          cancel: step.cancel,
          danger: step.danger === true,
        })) === true
      )
    case 'prompt':
    case 'alert':
      return textDialog(ctx, step)
    default:
      throw new Error('unknown step')
  }
}

function cancelFlow(ctx, flow) {
  const id = flow.id
  flow.id = undefined
  if (id === undefined) return
  try {
    ctx.client
      .rpc(RPC)
      .flowCancel({ flow: id })
      .catch(() => {})
  } catch {
    // The server half drops an unanswered flow after its idle timeout.
  }
}

// One flow at a time per window; the server half keeps its state and every value.
async function runFlow(ctx, command, flows) {
  if (flows.current !== undefined)
    return show(ctx, { title: TITLE, message: BUSY, variant: 'info' })
  const flow = { id: undefined, cancelled: false }
  flows.current = flow
  try {
    const rpc = ctx.client.rpc(RPC)
    let reply = await rpc.flowStart({ command })
    for (;;) {
      flow.id = isStep(reply) ? reply.flow : undefined
      if (flow.cancelled) return cancelFlow(ctx, flow)
      if (Array.isArray(reply?.toasts))
        reply.toasts.filter(isFlowToast).forEach((toast) => show(ctx, toast))
      if (reply?.done === true) return
      if (!isStep(reply)) throw new Error('malformed reply')
      const answer = await ask(ctx, reply.step)
      if (flow.cancelled) return
      reply = await rpc.flowAnswer({ flow: reply.flow, seq: reply.seq, answer })
    }
  } catch (error) {
    // A refusal leaves the flow open on the server half, so it is cancelled like any failure.
    if (!flow.cancelled)
      show(
        ctx,
        error?.type === 'refused'
          ? { title: TITLE, message: REFUSED, variant: 'warning' }
          : { title: TITLE, message: STOPPED, variant: 'error' }
      )
    cancelFlow(ctx, flow)
  } finally {
    if (flows.current === flow) flows.current = undefined
  }
}

module.exports = {
  setup(ctx) {
    let sent
    const report = (resend) => {
      try {
        // The saved id, not data-theme: a theme preview changes data-theme without saving.
        const theme = localStorage.getItem('opencode-theme-id') || DEFAULT_THEME
        const body = { theme, mode: ctx.appearance.mode() }
        const key = JSON.stringify(body)
        if (key === sent && !resend) return
        sent = key
        ctx.client
          .rpc(RPC)
          .theme(body)
          .catch(() => {
            if (sent === key) sent = undefined
          })
      } catch {
        // No storage, appearance or RPC: nothing to report, and the host must never see a throw.
      }
    }
    let timer
    let retry
    let observer
    try {
      report()
      retry = setTimeout(report, FIRST_RETRY_MS)
      timer = setInterval(() => report(true), RESEND_MS)
      observer = new MutationObserver(() => report())
      observer.observe(document.documentElement, {
        attributes: true,
        attributeFilter: ['data-theme', 'data-color-scheme'],
      })
    } catch {
      // Without an observer the resend still reports a change, within RESEND_MS.
    }
    try {
      if (Command && typeof ctx.add === 'function')
        ctx.add(Command, {
          id: 'open-dashboard',
          title: 'Open Token Splitwise dashboard',
          description: 'In your browser',
          run: () => openDashboard(ctx),
        })
    } catch {
      // The palette goes without the command.
    }
    const flows = { current: undefined }
    try {
      if (Command && solid && typeof ctx.add === 'function')
        for (const [id, title, keywords] of FLOW_COMMANDS)
          ctx.add(Command, {
            id,
            title,
            description: TITLE,
            keywords: `token splitwise ${keywords}`,
            group: TITLE,
            slash: { name: id },
            run: () => runFlow(ctx, id, flows),
          })
    } catch {
      // The palette goes without the commands; the TUI still has them.
    }
    const following = new AbortController()
    if (
      typeof ctx.client?.event?.subscribe === 'function' &&
      typeof ctx.toast?.show === 'function'
    )
      followToasts(ctx, following.signal).catch(() => {})
    return () => {
      following.abort()
      clearInterval(timer)
      clearTimeout(retry)
      if (observer) observer.disconnect()
      const flow = flows.current
      if (flow !== undefined) {
        flow.cancelled = true
        cancelFlow(ctx, flow)
      }
    }
  },
}
