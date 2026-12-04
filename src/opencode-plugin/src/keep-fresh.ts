import { type ApiClient, ApiError, unwrap } from '@token-splitwise/sdk'
import { codexSignIn, records } from './opencode-providers'
import type { TuiContext } from './tui'

const KEY = 'keep-fresh'
const POLL_MS = 60_000
const MAX_BACKOFF = 16

/** A Codex provider registered from OpenCode: ids and an expiry time only, never a token. */
export interface Login {
  readonly origin: string
  readonly provider: string
  readonly credential: string
  readonly expires?: number
}

interface Logins {
  logins: Login[]
}

type Storage = TuiContext['storage']

export async function rememberLogin(
  storage: Storage,
  login: Login
): Promise<void> {
  const [, save] = storage.store<Logins>(KEY, { initial: { logins: [] } })
  await save((draft) => {
    draft.logins = [
      ...draft.logins.filter(
        (other) =>
          other.origin !== login.origin || other.provider !== login.provider
      ),
      login,
    ]
  })
}

/**
 * While OpenCode runs, sends each remembered Codex provider the token OpenCode renewed. It only
 * reads OpenCode's stored credentials, so it never refreshes one itself. Resolves on abort; never
 * rejects.
 */
export async function startKeepFresh({
  client,
  origin,
  opencode,
  storage,
  signal,
  sleep = wait,
}: {
  readonly client: ApiClient
  readonly origin: string
  readonly opencode: { readonly credential: { list(): Promise<unknown> } }
  readonly storage: Storage
  readonly signal: AbortSignal
  readonly sleep?: (ms: number, signal: AbortSignal) => Promise<void>
}): Promise<void> {
  const [saved, save] = storage.store<Logins>(KEY, {
    initial: { logins: [] },
  })
  const sent = new Map<string, string>()

  const refresh = async (login: Login, value: unknown): Promise<void> => {
    const codex = codexSignIn(value)
    if (typeof codex === 'string') return
    const seen = sent.get(login.provider) ?? codex.access
    sent.set(login.provider, seen)
    if (codex.expires === login.expires && codex.access === seen) return
    try {
      await unwrap(
        client.PATCH('/providers/{providerId}', {
          params: { path: { providerId: login.provider } },
          body: {
            credential: codex.access,
            credential_expires_at: new Date(codex.expires).toISOString(),
            credential_account_id: codex.accountId,
          },
        })
      )
    } catch (error) {
      if (!(error instanceof ApiError && error.status === 404)) throw error
      await save((draft) => {
        draft.logins = draft.logins.filter(
          (other) =>
            other.origin !== origin || other.provider !== login.provider
        )
      })
      return
    }
    sent.set(login.provider, codex.access)
    await save((draft) => {
      draft.logins = draft.logins.map((other) =>
        other.origin === origin && other.provider === login.provider
          ? { ...other, expires: codex.expires }
          : other
      )
    })
  }

  const tick = async (): Promise<boolean> => {
    const mine = saved.logins.filter((login) => login.origin === origin)
    if (mine.length === 0) return true
    try {
      const credentials = records(await opencode.credential.list())
      for (const login of mine) {
        const credential = credentials.find(
          (item) => item.id === login.credential
        )
        if (credential !== undefined) await refresh(login, credential.value)
      }
      return true
    } catch (error) {
      // The status only: a message could carry a token.
      console.debug(
        `[token-splitwise] keep-fresh failed: ${
          error instanceof ApiError ? `HTTP ${error.status}` : 'no answer'
        }`
      )
      return false
    }
  }

  let failures = 0
  while (!signal.aborted) {
    failures = (await tick()) ? 0 : failures + 1
    if (signal.aborted) return
    await sleep(POLL_MS * Math.min(2 ** failures, MAX_BACKOFF), signal)
  }
}

function wait(ms: number, signal: AbortSignal): Promise<void> {
  return new Promise((resolve) => {
    const timer = setTimeout(resolve, ms)
    signal.addEventListener(
      'abort',
      () => {
        clearTimeout(timer)
        resolve()
      },
      { once: true }
    )
  })
}
