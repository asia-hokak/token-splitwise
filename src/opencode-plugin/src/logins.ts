import type { TuiContext } from './tui'

export const KEY = 'keep-fresh'

/** A Codex provider registered from OpenCode: ids and an expiry time only, never a token. */
export interface Login {
  readonly origin: string
  /** A hash of the server and the session that saved it; absent on logins saved before. */
  readonly owner?: string
  readonly provider: string
  readonly credential: string
  readonly expires?: number
}

export interface Logins {
  logins: Login[]
}

export type Storage = TuiContext['storage']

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
