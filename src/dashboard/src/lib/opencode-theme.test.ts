import { describe, expect, test } from 'bun:test'
import { palettes } from '@/components/theme-provider'
import { openCodeTheme } from './opencode-theme'

describe('openCodeTheme', () => {
  test('an OpenCode id that is one of our palettes maps to itself', () => {
    for (const { value } of palettes)
      expect(openCodeTheme({ theme: value, mode: 'dark' })).toEqual({
        palette: value,
        mode: 'dark',
        themeAvailable: true,
      })
  })

  test('the TUI-only "opencode" theme maps to oc-2', () => {
    expect(openCodeTheme({ theme: 'opencode', mode: null }).palette).toBe(
      'oc-2'
    )
  })

  test('tokyonight maps 1:1', () => {
    expect(openCodeTheme({ theme: 'tokyonight', mode: 'dark' }).palette).toBe(
      'tokyonight'
    )
  })

  for (const theme of ['opencode-classic', 'system', 'no-such-theme'])
    test(`${theme} gives the mode only`, () => {
      expect(openCodeTheme({ theme, mode: 'light' })).toEqual({
        palette: null,
        mode: 'light',
        themeAvailable: false,
      })
    })

  test('nothing reported is not an unavailable theme', () => {
    expect(openCodeTheme({ theme: null, mode: null })).toEqual({
      palette: null,
      mode: null,
      themeAvailable: true,
    })
  })

  test('a mode outside the contract is ignored', () => {
    // An off-contract response, as a misbehaving server might send.
    const mode = 'system' as unknown as null
    expect(openCodeTheme({ theme: 'nord', mode }).mode).toBe(null)
  })
})
