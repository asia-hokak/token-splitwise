import { afterEach, describe, expect, spyOn, test } from 'bun:test'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createApiClient } from './config'
import { SESSION, stubFetch, waitFor } from './test-support'
import { cliConfigPath, startThemeSync, themeName } from './theme-sync'

const dirs: string[] = []

afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true })
})

/** Tests must never read the real ~/.config/opencode. */
function configDir(cliJson?: string) {
  const dir = mkdtempSync(join(tmpdir(), 'ts-plugin-cli-'))
  dirs.push(dir)
  if (cliJson !== undefined) writeFileSync(join(dir, 'cli.json'), cliJson)
  return { dir, env: { OPENCODE_CONFIG_DIR: dir } }
}

describe('cliConfigPath', () => {
  test('resolves the directory as OpenCode does', () => {
    expect(
      cliConfigPath({
        OPENCODE_CONFIG_DIR: '/oc',
        XDG_CONFIG_HOME: '/x',
        HOME: '/home/a',
      })
    ).toBe('/oc/cli.json')
    expect(cliConfigPath({ XDG_CONFIG_HOME: '/x', HOME: '/home/a' })).toBe(
      '/x/opencode/cli.json'
    )
    expect(
      cliConfigPath({
        OPENCODE_CONFIG_DIR: '',
        XDG_CONFIG_HOME: '',
        HOME: '/home/a',
      })
    ).toBe('/home/a/.config/opencode/cli.json')
    expect(cliConfigPath({})).toBeUndefined()
  })
})

describe('themeName', () => {
  test('reads theme.name from JSONC with comments and trailing commas', () => {
    const { env } = configDir(
      '{\n  // picked with /theme\n  "theme": { "name": "tokyonight", /* x */ },\n}\n'
    )
    expect(themeName(env)).toBe('tokyonight')
  })

  test('finds cli.json under XDG_CONFIG_HOME', () => {
    const { dir } = configDir()
    mkdirSync(join(dir, 'opencode'))
    writeFileSync(
      join(dir, 'opencode', 'cli.json'),
      '{"theme":{"name":"nord"}}'
    )
    expect(themeName({ XDG_CONFIG_HOME: dir, HOME: '/nonexistent' })).toBe(
      'nord'
    )
  })

  test.each([
    ['the file is missing', undefined],
    ['the file is not JSONC', '{"theme": {"name": "nord"'],
    ['there is no theme', '{"tabs": {}}'],
    ['the name is not a string', '{"theme": {"name": 5}}'],
  ])('is OpenCode default "opencode" when %s', (_name, cliJson) => {
    expect(themeName(configDir(cliJson).env)).toBe('opencode')
  })

  test.each([
    ['uppercase', 'MyTheme'],
    ['too long', 'a'.repeat(33)],
    ['empty', ''],
    ['a path', '../x'],
  ])('is null for a name the contract cannot carry (%s)', (_name, name) => {
    const { env } = configDir(JSON.stringify({ theme: { name } }))
    expect(themeName(env)).toBeNull()
  })

  test('takes the name from OPENCODE_CLI_CONFIG_CONTENT first', () => {
    const { env } = configDir('{"theme":{"name":"nord"}}')
    expect(
      themeName({
        ...env,
        OPENCODE_CLI_CONFIG_CONTENT: '{"theme":{"name":"dracula"}}',
      })
    ).toBe('dracula')
    expect(
      themeName({ ...env, OPENCODE_CLI_CONFIG_CONTENT: '{"tabs":{}}' })
    ).toBe('nord')
  })
})

describe('startThemeSync', () => {
  const config = {
    apiBaseUrl: 'https://splitwise.test/api',
    proxyBaseUrl: 'https://splitwise.test/v1',
    sessionToken: SESSION,
    apiKey: undefined,
  }

  function sync(
    env: Record<string, string>,
    mode: () => unknown,
    respond: () => Response = () => Response.json({})
  ) {
    const { fetchImpl, requests } = stubFetch(respond)
    const stop = startThemeSync({
      client: createApiClient(config, fetchImpl),
      env,
      mode,
      pollMs: 5,
    })
    const bodies = async () =>
      Promise.all(requests.map((request) => request.clone().json()))
    return { stop, requests, bodies }
  }

  test('sends {theme, mode} once at start and not again while unchanged', async () => {
    const { env } = configDir('{"theme":{"name":"nord"}}')
    const { stop, requests, bodies } = sync(env, () => 'dark')

    await waitFor(() => requests.length === 1)
    await Bun.sleep(30)
    stop()

    expect(requests).toHaveLength(1)
    expect(requests[0]?.method).toBe('PUT')
    expect(requests[0]?.url).toBe('https://splitwise.test/api/me/preferences')
    expect(requests[0]?.headers.get('Authorization')).toBe(`Bearer ${SESSION}`)
    expect(await bodies()).toEqual([{ theme: 'nord', mode: 'dark' }])
  })

  test('sends again after the theme or the mode changes', async () => {
    const { dir, env } = configDir('{"theme":{"name":"nord"}}')
    let mode: unknown = 'dark'
    const { stop, requests, bodies } = sync(env, () => mode)

    await waitFor(() => requests.length === 1)
    writeFileSync(join(dir, 'cli.json'), '{"theme":{"name":"catppuccin"}}')
    await waitFor(() => requests.length === 2)
    mode = 'light'
    await waitFor(() => requests.length === 3)
    mode = 'system'
    await waitFor(() => requests.length === 4)
    stop()

    expect(await bodies()).toEqual([
      { theme: 'nord', mode: 'dark' },
      { theme: 'catppuccin', mode: 'dark' },
      { theme: 'catppuccin', mode: 'light' },
      { theme: 'catppuccin', mode: null },
    ])
  })

  test.each([500, 429])(
    'retries HTTP %i on the next poll and logs it once',
    async (failure) => {
      const { env } = configDir()
      const debug = spyOn(console, 'debug').mockImplementation(() => {})
      let status: number = failure
      const { stop, requests } = sync(
        env,
        () => 'dark',
        () => Response.json({}, { status })
      )
      try {
        await waitFor(() => requests.length === 3)
        status = 200
        await waitFor(() => requests.length === 4)
        await Bun.sleep(30)
        stop()

        expect(requests).toHaveLength(4)
        expect(debug).toHaveBeenCalledTimes(1)
        expect(String(debug.mock.calls[0]?.[0])).toContain(`HTTP ${failure}`)
        expect(String(debug.mock.calls[0]?.[0])).not.toContain(SESSION)
      } finally {
        debug.mockRestore()
      }
    }
  )

  test.each([404, 401])(
    'does not repeat a PUT refused with HTTP %i until the theme changes',
    async (status) => {
      const { dir, env } = configDir('{"theme":{"name":"nord"}}')
      const debug = spyOn(console, 'debug').mockImplementation(() => {})
      const { stop, requests, bodies } = sync(
        env,
        () => 'dark',
        () => Response.json({}, { status })
      )
      try {
        await waitFor(() => requests.length === 1)
        await Bun.sleep(30)
        expect(requests).toHaveLength(1)
        writeFileSync(join(dir, 'cli.json'), '{"theme":{"name":"catppuccin"}}')
        await waitFor(() => requests.length === 2)
        await Bun.sleep(30)
        stop()

        expect(requests).toHaveLength(2)
        expect(await bodies()).toEqual([
          { theme: 'nord', mode: 'dark' },
          { theme: 'catppuccin', mode: 'dark' },
        ])
        expect(debug).toHaveBeenCalledTimes(1)
      } finally {
        debug.mockRestore()
      }
    }
  )

  test('stop() ends the polling', async () => {
    const { dir, env } = configDir('{"theme":{"name":"nord"}}')
    const { stop, requests } = sync(env, () => 'dark')

    await waitFor(() => requests.length === 1)
    stop()
    writeFileSync(join(dir, 'cli.json'), '{"theme":{"name":"catppuccin"}}')
    await Bun.sleep(30)

    expect(requests).toHaveLength(1)
  })
})
