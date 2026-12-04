'use strict'

// The window half of the desktop theme report. Plain CommonJS: OpenCode 2.4 evaluates this file
// as is, with no build step. The server half (theme-sync.ts) holds the session token.
const RPC = { id: 'token-splitwise', methods: { theme: {} }, events: {} }
// What OpenCode 2.4's desktop app shows while no theme is saved.
const DEFAULT_THEME = 'oc-2'

module.exports = {
  setup(ctx) {
    let sent
    const report = () => {
      try {
        // The saved id, not data-theme: a theme preview changes data-theme without saving.
        const theme = localStorage.getItem('opencode-theme-id') || DEFAULT_THEME
        const body = { theme, mode: ctx.appearance.mode() }
        const key = JSON.stringify(body)
        if (key === sent) return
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
    try {
      report()
      const observer = new MutationObserver(report)
      observer.observe(document.documentElement, {
        attributes: true,
        attributeFilter: ['data-theme', 'data-color-scheme'],
      })
      return () => observer.disconnect()
    } catch {
      return undefined
    }
  },
}
