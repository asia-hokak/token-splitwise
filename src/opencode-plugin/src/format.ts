import {
  type Money,
  type components,
  formatUsd,
  fromNano,
  parsePositiveAmount,
} from '@token-splitwise/sdk'
import type { SelectOption, Ui } from './tui'

type Model = components['schemas']['Model']
type UserRef = components['schemas']['UserRef']
export type Variant = Parameters<Ui['toast']['show']>[0]['variant']

const MODELS_SHOWN = 3
// OpenCode 2.4.4 cuts a select row (title, description, footer) at the dialog's width, mid-word
// and without an ellipsis. Its dialog is this wide, at most the terminal width less 2, and a row
// is the dialog less 4 cells on each side.
const DIALOG_WIDTH = { large: 88, xlarge: 116 } as const
const ROW_INSET = 8
const TITLE_WIDTH = 61
const DETAIL_SEPARATOR = ' · '
export const UNKNOWN_AMOUNT = 'an unknown amount'
export const PAGE_LIMIT = 100
export const MAX_PAGES = 10

let terminalWidth: () => number | undefined = () => undefined

export function followTerminalWidth(read: () => number | undefined): void {
  terminalWidth = read
}

function rowWidth(size: keyof typeof DIALOG_WIDTH): number {
  const columns = terminalWidth()
  const dialog = DIALOG_WIDTH[size]
  return (
    (columns === undefined ? dialog : Math.min(dialog, columns - 2)) - ROW_INSET
  )
}

export interface Page<Item> {
  readonly items: readonly Item[]
  readonly next_cursor?: string | null
}

// Names and messages are written by other users: control, format (bidi, zero-width) and lone
// surrogate characters could move the cursor, restyle or reorder the text around them.
export function plain(text: unknown, fallback = '', maxChars = 200): string {
  if (typeof text !== 'string') return fallback
  const chars = Array.from(
    text
      .replace(/[\p{Cf}\p{Cs}]/gu, '')
      .replace(/[\p{Cc}\s]+/gu, ' ')
      .trim()
  )
  if (chars.length === 0) return fallback
  return chars.length <= maxChars
    ? chars.join('')
    : `${chars.slice(0, maxChars - 1).join('')}…`
}

export function modelSummary(models: readonly Model[]): string {
  const names = models.map((model) =>
    plain(model.display_name, plain(model.id))
  )
  if (names.length === 0) return 'no models listed'
  const hidden = names.length - MODELS_SHOWN
  const shown = names.slice(0, MODELS_SHOWN).join(', ')
  return hidden > 0 ? `${shown} +${hidden} more` : shown
}

export async function selectWide<Value>(
  ui: Ui,
  options: {
    readonly title: string
    readonly placeholder?: string
    readonly options: readonly SelectOption<Value>[]
  },
  size: 'large' | 'xlarge' = 'large',
  droppedNoun?: string
): Promise<Value | undefined> {
  const picked = ui.dialog.select({
    ...options,
    options: options.options.map((option) =>
      fitDescription(option, rowWidth(size), droppedNoun)
    ),
  })
  // select opens its dialog synchronously; the default size truncates descriptions.
  ui.dialog.set({ size })
  return picked
}

// OpenCode never shrinks the footer, so a count of dropped details there stays visible.
function fitDescription<Value>(
  option: SelectOption<Value>,
  rowWidth: number,
  droppedNoun?: string
): SelectOption<Value> {
  if (option.description === undefined) return option
  const details = option.description.split(DETAIL_SEPARATOR)
  const keeping = (kept: number) => {
    const dropped = details.length - kept
    const footer =
      droppedNoun !== undefined && dropped > 0
        ? `+${count(dropped, `more ${droppedNoun}`)}`
        : option.footer
    return { ...option, ...(footer !== undefined && { footer }) }
  }
  for (let kept = details.length; kept > 0; kept--) {
    const fitted = keeping(kept)
    const description = details.slice(0, kept).join(DETAIL_SEPARATOR)
    if (width(description) <= room(fitted, rowWidth))
      return { ...fitted, description }
  }
  const fitted = keeping(1)
  return {
    ...fitted,
    description: wholeWordsThatFit(details[0] ?? '', room(fitted, rowWidth)),
  }
}

// OpenCode shows a category in the footer's place only for a select given `search`; ours is not.
function room(option: SelectOption<unknown>, rowWidth: number): number {
  const footer = width(option.footer)
  return (
    rowWidth -
    Math.min(width(option.title), TITLE_WIDTH) -
    1 -
    (footer === 0 ? 0 : footer + 1)
  )
}

function wholeWordsThatFit(text: string, room: number): string | undefined {
  const words = text.split(' ')
  for (let kept = words.length - 1; kept > 0; kept--) {
    const shortened = `${words.slice(0, kept).join(' ')}…`
    if (width(shortened) <= room) return shortened
  }
  return undefined
}

export function shortName(name: string, room: number): string {
  if (width(name) <= room) return name
  const words = wholeWordsThatFit(name, room)
  if (words !== undefined) return words
  let kept = ''
  for (const char of name) {
    if (width(`${kept}${char}…`) > room) break
    kept += char
  }
  return `${kept}…`
}

export function width(text: string | undefined): number {
  return text === undefined ? 0 : Bun.stringWidth(text)
}

export function label(text: string | undefined, fallback: string): string {
  return plain(text, plain(fallback))
}

export function userName(user: UserRef): string {
  return label(user.display_name, user.handle)
}

// Usage costs are often fractions of a cent: rounding to cents would show real debts as $0.00.
export function usd(value: Money | bigint): string {
  try {
    return formatUsd(value, { fractionDigits: 'exact' })
  } catch {
    return UNKNOWN_AMOUNT
  }
}

export function day(timestamp: string): string | undefined {
  // new Date(null) is the epoch, not an invalid date.
  if (typeof timestamp !== 'string') return undefined
  const date = new Date(timestamp)
  if (Number.isNaN(date.getTime())) return undefined
  return `${date.toISOString().slice(0, 16).replace('T', ' ')} UTC`
}

/** The one check for typed request amounts: "5", "12.50" or "$12.50", as PositiveMoney. */
export function parseUsd(text: string): Money | undefined {
  try {
    return fromNano(parsePositiveAmount(text.trim().replace(/^\$/, '')))
  } catch {
    return undefined
  }
}

export function firstPage(title: string, page: Page<unknown>): string {
  return typeof page.next_cursor === 'string'
    ? `${title} (first ${page.items.length})`
    : title
}

// A list filtered or searched here must not miss items past the first page.
export async function allPages<Item>(
  fetchPage: (cursor: string | undefined) => Promise<Page<Item>>,
  maxPages = MAX_PAGES
): Promise<Page<Item>> {
  const items: Item[] = []
  const seen = new Set<string>()
  let cursor: string | undefined
  for (let page = 0; page < maxPages; page++) {
    const { items: batch, next_cursor } = await fetchPage(cursor)
    items.push(...batch)
    if (typeof next_cursor !== 'string') return { items, next_cursor: null }
    if (seen.has(next_cursor)) break
    seen.add(next_cursor)
    cursor = next_cursor
  }
  return { items, next_cursor: cursor ?? null }
}

export function listAll<Item>(
  fetchPage: (query: { limit: number; cursor?: string }) => Promise<Page<Item>>,
  limit = PAGE_LIMIT,
  maxPages = MAX_PAGES
): Promise<Page<Item>> {
  return allPages((cursor) => fetchPage({ limit, cursor }), maxPages)
}

// The SDK does not check responses: a number the server sent may be any JSON value.
export function num(value: unknown): string {
  return typeof value === 'number' && Number.isFinite(value)
    ? String(value)
    : '?'
}

export function count(n: number, noun: string): string {
  return `${num(n)} ${noun}${n === 1 ? '' : 's'}`
}

export function toast(ui: Ui, message: string, variant: Variant): void {
  ui.toast.show({ title: 'Token Splitwise', message, variant })
}

export function info(ui: Ui, title: string, message: string): void {
  ui.toast.show({ title, message, variant: 'info' })
}

export function success(ui: Ui, title: string, message: string): void {
  ui.toast.show({ title, message, variant: 'success' })
}

export function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

// Bounds follow the database: provider display names <= 64 chars, handles <= 32.
export function modelName(
  item: Record<string, unknown>,
  id: string,
  twin?: string
): string {
  const provider = plain(item.provider_display_name, '', 64)
  const model = id.slice(id.indexOf('/') + 1)
  if (provider === '' || model === '' || typeof item.own !== 'boolean')
    return id
  if (item.own) return `${model} · Your ${provider}`
  const owner = plain(item.owned_by, '', 32)
  if (owner === '') return id
  const name = `${model} · ${owner}'s ${provider}`
  return twin === undefined ? name : `${name}${DETAIL_SEPARATOR}${twin}`
}

export interface Twin {
  readonly id: string
  readonly terms?: { readonly ends_at: string; readonly usd_limit?: Money }
}

/** Labels that tell apart shares whose models would get the same name; none for one share. */
export function twinLabels(shares: readonly Twin[]): Map<string, string> {
  if (shares.length < 2) return new Map()
  const until = ({ terms }: Twin) => `until ${day(terms?.ends_at ?? '')}`
  const limit = ({ terms }: Twin) =>
    terms?.usd_limit ? `${usd(terms.usd_limit)} limit` : 'no USD cap'
  // Share ids are UUIDv7: twins created close together share their leading characters.
  const idTail = ({ id }: Twin) =>
    `share ${Array.from(plain(id)).slice(-4).join('')}`
  const known = shares.every(
    ({ terms }) => terms !== undefined && day(terms.ends_at) !== undefined
  )
  const tellsApart = (label: (share: Twin) => string) =>
    known && new Set(shares.map(label)).size === shares.length
  const label = [until, limit].find(tellsApart) ?? idTail
  return new Map(shares.map((share) => [share.id, label(share)]))
}
