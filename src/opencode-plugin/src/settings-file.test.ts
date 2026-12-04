import { afterEach, describe, expect, test } from 'bun:test'
import {
  chmodSync,
  lstatSync,
  mkdirSync,
  readFileSync,
  readdirSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs'
import { dirname, join } from 'node:path'
import {
  deleteSettings,
  readSettings,
  saveSettings,
  settingsPath,
  updateSettings,
} from './settings-file'
import { KEY, SESSION, removeDataHomes, tempDataHome } from './test-support'

afterEach(removeDataHomes)

function writeRaw(path: string, content: string, mode = 0o600) {
  mkdirSync(dirname(path), { recursive: true, mode: 0o700 })
  writeFileSync(path, content, { mode })
  chmodSync(path, mode)
}

const mode = (path: string) => lstatSync(path).mode & 0o777

describe('settingsPath', () => {
  test('uses XDG_DATA_HOME, else ~/.local/share, else nothing', () => {
    expect(settingsPath({ XDG_DATA_HOME: '/x/data', HOME: '/home/a' })).toBe(
      '/x/data/token-splitwise/plugin.json'
    )
    expect(settingsPath({ HOME: '/home/a' })).toBe(
      '/home/a/.local/share/token-splitwise/plugin.json'
    )
    expect(settingsPath({ XDG_DATA_HOME: 'relative', HOME: '/home/a' })).toBe(
      '/home/a/.local/share/token-splitwise/plugin.json'
    )
    expect(settingsPath({})).toBeUndefined()
  })
})

describe('readSettings', () => {
  test('treats a missing file, or no home at all, as empty settings', () => {
    const { env } = tempDataHome()
    expect(readSettings(env)).toEqual({ settings: {} })
    expect(readSettings({})).toEqual({ settings: {} })
  })

  test('reads every field of a version 1 file', () => {
    const { env, path } = tempDataHome()
    const settings = {
      url: 'https://splitwise.test',
      apiKey: KEY,
      sessionToken: SESSION,
      session: { handle: 'alice', expiresAt: '2027-02-01T00:00:00Z' },
      createdKeyId: 'key_1',
    }
    writeRaw(path, JSON.stringify({ version: 1, ...settings }))
    expect(readSettings(env)).toEqual({ settings })
  })

  test('refuses a file other users can read and says how to fix it', () => {
    const { env, path } = tempDataHome()
    writeRaw(path, JSON.stringify({ version: 1, apiKey: KEY }), 0o644)
    const read = readSettings(env)
    expect(read.settings).toEqual({})
    expect(read.problem).toBe(
      `Ignored the settings file ${path}: other users can read or change it; run "chmod 600 ${path}"`
    )
  })

  test('refuses a symlink, even to a private file', () => {
    const { env, path } = tempDataHome()
    const target = join(dirname(dirname(path)), 'elsewhere.json')
    writeRaw(target, JSON.stringify({ version: 1, apiKey: KEY }))
    mkdirSync(dirname(path))
    symlinkSync(target, path)
    expect(readSettings(env)).toEqual({
      settings: {},
      problem: `Ignored the settings file ${path}: it is not a regular file`,
    })
  })

  test('refuses a directory in its place', () => {
    const { env, path } = tempDataHome()
    mkdirSync(path, { recursive: true })
    expect(readSettings(env).problem).toContain('it is not a regular file')
  })

  test('refuses a file over 16 KiB', () => {
    const { env, path } = tempDataHome()
    writeRaw(path, JSON.stringify({ version: 1, url: 'x'.repeat(16 * 1024) }))
    expect(readSettings(env)).toEqual({
      settings: {},
      problem: `Ignored the settings file ${path}: it is larger than 16 KiB`,
    })
  })

  test('refuses bad JSON without echoing the content', () => {
    const { env, path } = tempDataHome()
    writeRaw(path, `{"version":1,"apiKey":"${KEY}"`)
    const read = readSettings(env)
    expect(read).toEqual({
      settings: {},
      problem: `Ignored the settings file ${path}: it is not valid JSON`,
    })
  })

  test.each([
    ['an unknown version', { version: 2, apiKey: KEY }, 'unsupported version'],
    ['no version', { apiKey: KEY }, 'unsupported version'],
    ['not an object', [1], 'unsupported version'],
    ['a field of the wrong type', { version: 1, apiKey: 7 }, '"apiKey"'],
    [
      'a session without a handle',
      { version: 1, session: { expiresAt: '2027-02-01T00:00:00Z' } },
      '"session"',
    ],
  ])('ignores a file with %s and gives a reason', (_name, body, expected) => {
    const { env, path } = tempDataHome()
    writeRaw(path, JSON.stringify(body))
    const read = readSettings(env)
    expect(read.settings).toEqual({})
    expect(read.problem).toContain(expected)
    expect(read.problem).not.toContain(KEY)
  })
})

describe('saveSettings', () => {
  test('writes a 0600 file in a 0700 directory and reads it back', () => {
    const { env, path } = tempDataHome()
    saveSettings(env, { url: 'https://splitwise.test', apiKey: KEY })

    expect(mode(path)).toBe(0o600)
    expect(mode(dirname(path))).toBe(0o700)
    expect(JSON.parse(readFileSync(path, 'utf8'))).toEqual({
      url: 'https://splitwise.test',
      apiKey: KEY,
      version: 1,
    })
    expect(readSettings(env)).toEqual({
      settings: { url: 'https://splitwise.test', apiKey: KEY },
    })
  })

  test('tightens an existing directory to 0700', () => {
    const { env, path } = tempDataHome()
    mkdirSync(dirname(path), { recursive: true })
    chmodSync(dirname(path), 0o755)
    saveSettings(env, { url: 'https://splitwise.test' })
    expect(mode(dirname(path))).toBe(0o700)
  })

  test('replaces the file atomically, leaving no temp file, and fixes a loose mode', () => {
    const { env, path } = tempDataHome()
    writeRaw(path, '{}', 0o644)
    saveSettings(env, { url: 'https://a.test' })
    saveSettings(env, { url: 'https://b.test' })

    expect(readdirSync(dirname(path))).toEqual(['plugin.json'])
    expect(mode(path)).toBe(0o600)
    expect(readSettings(env).settings).toEqual({ url: 'https://b.test' })
  })

  test('replaces a symlink instead of writing through it', () => {
    const { env, path } = tempDataHome()
    const target = join(dirname(dirname(path)), 'elsewhere.json')
    writeRaw(target, 'untouched')
    mkdirSync(dirname(path))
    symlinkSync(target, path)
    saveSettings(env, { url: 'https://splitwise.test' })

    expect(readFileSync(target, 'utf8')).toBe('untouched')
    expect(lstatSync(path).isFile()).toBe(true)
  })

  test('fails loudly when no home is known', () => {
    expect(() => saveSettings({}, {})).toThrow(
      'Neither XDG_DATA_HOME nor HOME is set'
    )
  })
})

describe('updateSettings and deleteSettings', () => {
  test('merges into the saved settings, and an undefined value removes a field', () => {
    const { env } = tempDataHome()
    saveSettings(env, { url: 'https://splitwise.test', apiKey: KEY })
    updateSettings(env, { sessionToken: SESSION, apiKey: undefined })
    expect(readSettings(env).settings).toEqual({
      url: 'https://splitwise.test',
      sessionToken: SESSION,
    })
  })

  test('starts from empty when the current file was refused', () => {
    const { env, path } = tempDataHome()
    writeRaw(path, JSON.stringify({ version: 1, apiKey: KEY }), 0o666)
    updateSettings(env, { url: 'https://splitwise.test' })
    expect(readSettings(env)).toEqual({
      settings: { url: 'https://splitwise.test' },
    })
  })

  test('deletes the file, and deleting a missing file is fine', () => {
    const { env, path } = tempDataHome()
    saveSettings(env, { url: 'https://splitwise.test' })
    deleteSettings(env)
    deleteSettings(env)
    expect(readdirSync(dirname(path))).toEqual([])
    expect(readSettings(env)).toEqual({ settings: {} })
  })
})
