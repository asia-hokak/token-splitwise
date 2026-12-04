import { randomBytes } from 'node:crypto'
import {
  chmodSync,
  closeSync,
  fsyncSync,
  lstatSync,
  mkdirSync,
  openSync,
  readFileSync,
  renameSync,
  rmSync,
  writeSync,
} from 'node:fs'
import { dirname, isAbsolute, join } from 'node:path'

export interface SavedSettings {
  readonly url?: string
  readonly apiKey?: string
  readonly sessionToken?: string
  readonly session?: { readonly handle: string; readonly expiresAt: string }
  /** The id of an API key this plugin created, so forgetting the settings can revoke it. */
  readonly createdKeyId?: string
}

export interface SettingsRead {
  readonly settings: SavedSettings
  readonly problem?: string
}

type Env = Readonly<Record<string, string | undefined>>

const VERSION = 1
const MAX_BYTES = 16 * 1024
const STRING_FIELDS = ['url', 'apiKey', 'sessionToken', 'createdKeyId']
// Windows has no POSIX owner or mode bits to check.
const POSIX = process.platform !== 'win32'

export function settingsPath(env: Env): string | undefined {
  const xdg = env.XDG_DATA_HOME
  const home = env.HOME || env.USERPROFILE
  const base =
    xdg && isAbsolute(xdg) ? xdg : home ? join(home, '.local', 'share') : ''
  return base === '' ? undefined : join(base, 'token-splitwise', 'plugin.json')
}

/** Never throws: an unusable file reads as empty settings with a problem to show. */
export function readSettings(env: Env): SettingsRead {
  const path = settingsPath(env)
  if (path === undefined) return { settings: {} }
  const ignored = (reason: string): SettingsRead => ({
    settings: {},
    problem: `Ignored the settings file ${path}: ${reason}`,
  })
  let raw: string
  try {
    const stat = lstatSync(path)
    if (!stat.isFile()) return ignored('it is not a regular file')
    if (POSIX && stat.uid !== process.getuid?.())
      return ignored('it is owned by another user')
    if (POSIX && (stat.mode & 0o077) !== 0)
      return ignored(
        `other users can read or change it; run "chmod 600 ${path}"`
      )
    if (stat.size > MAX_BYTES) return ignored('it is larger than 16 KiB')
    raw = readFileSync(path, 'utf8')
  } catch (error) {
    if (isErrno(error, 'ENOENT')) return { settings: {} }
    return ignored('it could not be read')
  }
  let body: unknown
  try {
    body = JSON.parse(raw)
  } catch {
    return ignored('it is not valid JSON')
  }
  const parsed = parseSettings(body)
  return typeof parsed === 'string' ? ignored(parsed) : { settings: parsed }
}

/** Replaces the whole file; throws when it cannot be written. */
export function saveSettings(env: Env, settings: SavedSettings): void {
  const path = settingsPath(env)
  if (path === undefined)
    throw new Error('Neither XDG_DATA_HOME nor HOME is set')
  const dir = dirname(path)
  mkdirSync(dir, { recursive: true, mode: 0o700 })
  const stat = lstatSync(dir)
  if (!stat.isDirectory() || (POSIX && stat.uid !== process.getuid?.()))
    throw new Error(`${dir} is not a directory you own`)
  if (POSIX) chmodSync(dir, 0o700)
  const temp = join(dir, `.plugin.json.${randomBytes(8).toString('hex')}`)
  let fd: number | undefined
  try {
    fd = openSync(temp, 'wx', 0o600)
    writeSync(fd, `${JSON.stringify({ ...settings, version: VERSION })}\n`)
    fsyncSync(fd)
    closeSync(fd)
    fd = undefined
    renameSync(temp, path)
  } catch (error) {
    if (fd !== undefined) closeSync(fd)
    rmSync(temp, { force: true })
    throw error
  }
}

/** A field set to undefined is removed. A refused file is replaced, not merged. */
export function updateSettings(env: Env, changes: SavedSettings): void {
  saveSettings(env, { ...readSettings(env).settings, ...changes })
}

export function deleteSettings(env: Env): void {
  const path = settingsPath(env)
  if (path !== undefined) rmSync(path, { force: true })
}

function parseSettings(body: unknown): SavedSettings | string {
  if (!isRecord(body) || body.version !== VERSION)
    return 'it has an unsupported version'
  const settings: Record<string, unknown> = {}
  for (const field of STRING_FIELDS) {
    const value = body[field]
    if (value === undefined) continue
    if (typeof value !== 'string') return `its "${field}" is not a string`
    settings[field] = value
  }
  const { session } = body
  if (session !== undefined) {
    if (
      !isRecord(session) ||
      typeof session.handle !== 'string' ||
      typeof session.expiresAt !== 'string'
    )
      return 'its "session" needs a handle and an expiresAt'
    settings.session = { handle: session.handle, expiresAt: session.expiresAt }
  }
  return settings
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function isErrno(error: unknown, code: string): boolean {
  return error instanceof Error && 'code' in error && error.code === code
}
