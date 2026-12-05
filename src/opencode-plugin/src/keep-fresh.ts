import { type ApiClient, ApiError, unwrap } from '@token-splitwise/sdk'
import { codexSignIn, isCodexLogin, records } from './opencode-providers'
import type { TuiContext } from './tui'

const KEY = 'keep-fresh'
const POLL_MS = 60_000
const MAX_BACKOFF = 16

/** A Codex provider registered from OpenCode: ids and an expiry time only, never a token. */
export interface Login {
  readonly origin: string
  /** A hash of the server and the session that saved it; absent on logins saved before. */
  readonly owner?: string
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
  owner,
  opencode,
  storage,
  signal,
  sleep = wait,
}: {
  readonly client: ApiClient
  readonly origin: string
  /** Who the session belongs to, hashed as `Login.owner`. */
  readonly owner: string
  readonly opencode: { readonly credential: { list(): Promise<unknown> } }
  readonly storage: Storage
  readonly signal: AbortSignal
  readonly sleep?: (ms: number, signal: AbortSignal) => Promise<void>
}): Promise<void> {
  const [saved, save] = storage.store<Logins>(KEY, {
    initial: { logins: [] },
  })
  const sent = new Map<string, string>()
  // Unconfirmed logins the server hid from this session: not retried until the next start.
  const hidden = new Set<string>()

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
      // The server scopes a provider by owner, so only its owner's 404 means it is gone. Another
      // account, or a later session of the same one, keeps the login and adopts it on a 2xx.
      if (login.owner !== owner) {
        hidden.add(login.provider)
        return
      }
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
          ? { ...other, owner, expires: codex.expires }
          : other
      )
    })
  }

  // Per login and counted in polls, so one failing provider never stops or delays the others.
  const retries = new Map<string, { failures: number; due: number }>()
  let poll = 0

  const tick = async (): Promise<boolean> => {
    poll++
    const mine = saved.logins.filter(
      (login) => login.origin === origin && !hidden.has(login.provider)
    )
    if (mine.length === 0) return true
    let credentials: ReturnType<typeof records>
    try {
      credentials = records(await opencode.credential.list())
    } catch (error) {
      logFailure(error)
      return false
    }
    for (const login of mine) {
      const retry = retries.get(login.provider)
      if (retry !== undefined && poll < retry.due) continue
      const credential = credentials.find(
        (item) => item.id === login.credential
      )
      // Skipped, not dropped: OpenCode can rewrite a credential's method under the same id.
      if (credential === undefined || !isCodexLogin(credential.value)) continue
      try {
        await refresh(login, credential.value)
        retries.delete(login.provider)
      } catch (error) {
        logFailure(error)
        const failures = (retry?.failures ?? 0) + 1
        retries.set(login.provider, {
          failures,
          due: poll + Math.min(2 ** failures, MAX_BACKOFF),
        })
      }
    }
    return true
  }

  let failures = 0
  while (!signal.aborted) {
    failures = (await tick()) ? 0 : failures + 1
    if (signal.aborted) return
    await sleep(POLL_MS * Math.min(2 ** failures, MAX_BACKOFF), signal)
  }
}

// The status only: a message could carry a token.
function logFailure(error: unknown): void {
  console.debug(
    `[token-splitwise] keep-fresh failed: ${
      error instanceof ApiError ? `HTTP ${error.status}` : 'no answer'
    }`
  )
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
