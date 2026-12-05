'use strict'

// Plain CommonJS: OpenCode 2.4 evaluates this file as is, with no build step. The session
// token stays in the server half (theme-sync.ts, gui-feed.ts).
let Command
try {
  ;({ Command } = require('@opencode/plugin/gui'))
} catch {
  // A host without the GUI SDK gets no command; toasts and the theme still work.
}
const RPC = {
  id: 'token-splitwise',
  methods: { theme: {}, toasts: {}, dashboard: {} },
  events: {},
}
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
  show(ctx, { title: 'Token Splitwise', message, variant: 'warning' })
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
    }
  },
}
