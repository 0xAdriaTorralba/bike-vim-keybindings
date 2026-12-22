/**
 * Turns single key presses into vim commands.
 *
 * Grammar, with the count and the register optional and in either order:
 *
 *     ["x] [count] keys            3j   "ap   gg
 *     ["x] [count] op [count] key  d3j  2d3j  "ayy
 *
 * Two counts multiply, as in vim. Keep this file free of runtime imports so it
 * can run outside Bike.
 */
import type { Binding } from './keymap'

export interface ParsedCommand {
  binding: Binding
  count?: number
  /** `a`–`z`, `A`–`Z` (append) or `"`. */
  register?: string
}

export type ParseResult =
  /** Not a vim key: leave it to Bike. */
  | { type: 'pass' }
  /** Part of a command, or a key that cancelled one: consume it. */
  | { type: 'consumed' }
  | { type: 'run'; command: ParsedCommand }

const MAX_COUNT = 9999
const OPERATORS = new Set(['y', 'd', 'c', '>', '<'])

/**
 * Bike spells a shifted symbol with its modifier (`shift->`). Which symbols
 * need Shift depends on the keyboard layout, so compare the symbol alone.
 */
export function normalizeKey(key: string): string {
  const match = /^shift-(.)$/u.exec(key)
  return match && !/[\p{L}\p{N}]/u.test(match[1]) ? match[1] : key
}

function appendDigit(count: number | undefined, digit: string): number {
  return Math.min((count ?? 0) * 10 + Number(digit), MAX_COUNT)
}

export class KeyParser {
  private keys: string[] = []
  private count: number | undefined
  private motionCount: number | undefined
  private register: string | undefined
  private awaitingRegister = false

  get pending(): boolean {
    return this.keys.length > 0 || this.count !== undefined || this.register !== undefined || this.awaitingRegister
  }

  reset(): void {
    this.keys = []
    this.count = undefined
    this.motionCount = undefined
    this.register = undefined
    this.awaitingRegister = false
  }

  feed(rawKey: string, bindings: Binding[]): ParseResult {
    const key = normalizeKey(rawKey)
    if (key === 'escape') this.reset()

    if (this.awaitingRegister) {
      const name = /^(shift-)?([a-z])$/.exec(key)
      if (!name && key !== '"') return this.cancel(key)
      this.awaitingRegister = false
      this.register = name ? (name[1] ? name[2].toUpperCase() : name[2]) : '"'
      return { type: 'consumed' }
    }
    if (key === '"' && this.keys.length === 0) {
      this.awaitingRegister = true
      return { type: 'consumed' }
    }

    if (/^[0-9]$/.test(key)) {
      if (this.keys.length === 0 && (key !== '0' || this.count !== undefined)) {
        this.count = appendDigit(this.count, key)
        return { type: 'consumed' }
      }
      if (this.keys.length === 1 && OPERATORS.has(this.keys[0]) && (key !== '0' || this.motionCount !== undefined)) {
        this.motionCount = appendDigit(this.motionCount, key)
        return { type: 'consumed' }
      }
    }

    const typed = [...this.keys, key]
    let isPrefix = false
    for (const binding of bindings) {
      const keys = binding.keys.split(' ').map(normalizeKey)
      if (!typed.every((k, i) => k === keys[i])) continue
      if (keys.length > typed.length) {
        isPrefix = true
        continue
      }
      const command: ParsedCommand = { binding, count: this.totalCount(), register: this.register }
      this.reset()
      return { type: 'run', command }
    }
    if (isPrefix) {
      this.keys = typed
      return { type: 'consumed' }
    }
    return this.cancel(key)
  }

  private totalCount(): number | undefined {
    if (this.count === undefined && this.motionCount === undefined) return undefined
    return Math.min((this.count ?? 1) * (this.motionCount ?? 1), MAX_COUNT)
  }

  /**
   * An unknown key drops the pending command. A typed character is swallowed
   * with it; shortcuts and named keys (`command-s`, `return`) still reach Bike.
   */
  private cancel(key: string): ParseResult {
    const swallow = this.pending && /^(shift-)?.$/u.test(key)
    this.reset()
    return { type: swallow ? 'consumed' : 'pass' }
  }
}
