'use strict'

// Plain CommonJS: OpenCode 2.4 evaluates this file as is, with no build step. The session
// token stays in the server half (theme-sync.ts).
const RPC = { id: 'token-splitwise', methods: { theme: {} }, events: {} }
// What OpenCode 2.4's desktop app shows while no theme is saved.
const DEFAULT_THEME = 'oc-2'
// The server half skips a body it already saved, so a resend costs no PUT; it retries a PUT that
// failed and picks up a session token saved after the window opened.
const RESEND_MS = 30_000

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
    let observer
    try {
      report()
      timer = setInterval(() => report(true), RESEND_MS)
      observer = new MutationObserver(() => report())
      observer.observe(document.documentElement, {
        attributes: true,
        attributeFilter: ['data-theme', 'data-color-scheme'],
      })
    } catch {
      // Without an observer the resend still reports a change, within RESEND_MS.
    }
    return () => {
      clearInterval(timer)
      if (observer) observer.disconnect()
    }
  },
}
