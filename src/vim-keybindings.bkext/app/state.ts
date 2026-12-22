import { Disposable, Outline, OutlineEditor, Selection } from 'bike/app'

export const DEBUG = false

export function log(...args: unknown[]): void {
  if (DEBUG) console.log('[Vim]', ...args)
}

// MARK: - Settings
//
// Persisted through `bike.defaults` (UserDefaults, prefixed by Bike with the
// extension id) but read from memory, so a toggle takes effect immediately
// whatever the store does with the value.

const settings = { enabled: true, modeIndicator: true }

export function loadSettings(): void {
  settings.enabled = bike.defaults.get('enabled') !== false
  settings.modeIndicator = bike.defaults.get('modeIndicator') !== false
}

export function keybindingsEnabled(): boolean {
  return settings.enabled
}

export function setKeybindingsEnabled(enabled: boolean): void {
  settings.enabled = enabled
  bike.defaults.set('enabled', enabled)
}

export function indicatorEnabled(): boolean {
  return settings.modeIndicator
}

export function setIndicatorEnabled(enabled: boolean): void {
  settings.modeIndicator = enabled
  bike.defaults.set('modeIndicator', enabled)
}

// MARK: - Request
//
// The count and the register typed before a command. The key handler sets them
// just before it performs the command, and clears them right after, so a
// command started from the palette never sees an old count.

export interface Request {
  count?: number
  register?: string
}

let request: Request = {}

export function setRequest(next: Request): void {
  request = next
}

/** Read and clear the request. */
export function takeRequest(): Request {
  const current = request
  request = {}
  return current
}

// MARK: - Registers
//
// A register is an Outline holding copies of the yanked rows, built with
// `copyRows` in operators.ts. `insertRows(outline, …)` copies it back out.
// Shared by every editor, so you can yank in one window and paste in another.
// `"` is the unnamed register: it always holds the last yank or delete.

const UNNAMED = '"'
const registers = new Map<string, Outline>()

export function getRegister(name = UNNAMED): Outline | undefined {
  return registers.get(name.toLowerCase())
}

/** Store rows in a register; an uppercase name appends to it. */
export function setRegister(outline: Outline, name = UNNAMED): void {
  const key = name.toLowerCase()
  const existing = name !== key ? registers.get(key) : undefined
  let content = outline
  if (existing) {
    content = new Outline()
    content.insertRows(existing, content.root)
    content.insertRows(outline, content.root)
  }
  registers.set(key, content)
  registers.set(UNNAMED, content)
}

// MARK: - Visual mode
//
// Visual mode is the only mode the extension tracks itself. Normal vs insert
// is derived from the editor selection (block vs caret/text) so it can never
// drift from what Bike is actually doing. While visual mode is on, a
// selection observer on that editor ends it as soon as the selection stops
// being a block selection (mouse click, Bike's own commands, …), and
// `syncVisual` double-checks on every vim command in case the observer is
// late.

type VisualState = { editorId: string; editor: OutlineEditor; observer?: Disposable }

let visual: VisualState | undefined

export function isVisualActive(): boolean {
  return visual !== undefined
}

export function isVisual(editor: OutlineEditor): boolean {
  return visual !== undefined && visual.editorId === editor.id
}

export function enterVisual(editor: OutlineEditor): void {
  if (isVisual(editor)) return
  exitVisual()
  const state: VisualState = { editorId: editor.id, editor }
  visual = state
  try {
    state.observer = editor.observeSelection((selection) => {
      if (visual === state && selection && selection.type !== 'block') exitVisual()
    }, 50)
  } catch (error) {
    log('visual observer failed', error)
  }
  log('visual on')
  refreshIndicator(editor)
}

export function exitVisual(): void {
  if (!visual) return
  const { editor, observer } = visual
  visual = undefined
  observer?.dispose()
  log('visual off')
  refreshIndicator(editor)
}

/** End visual mode if its editor is no longer showing a block selection. */
export function syncVisual(): void {
  if (!visual) return
  try {
    const selection = visual.editor.selection
    if (!selection || selection.type !== 'block') exitVisual()
  } catch (error) {
    log('visual sync failed', error)
    exitVisual()
  }
}

// MARK: - Mode + status bar indicator

export type Mode = 'normal' | 'insert' | 'visual'

export function modeOf(editor: OutlineEditor, selection: Selection | undefined = editor.selection): Mode {
  if (selection && selection.type !== 'block') return 'insert'
  return isVisual(editor) ? 'visual' : 'normal'
}

const indicators = new Map<string, { mode: Mode; handle: Disposable }>()

/** Show `-- INSERT --` / `-- VISUAL --` in the editor status bar; nothing in normal mode. */
export function refreshIndicator(editor: OutlineEditor, selection?: Selection): void {
  try {
    const mode = modeOf(editor, selection ?? editor.selection)
    const key = editor.id
    const shown = indicators.get(key)
    if (shown?.mode === mode) return
    shown?.handle.dispose()
    indicators.delete(key)
    if (mode === 'normal' || !indicatorEnabled()) return
    const message = mode === 'insert' ? '-- INSERT --' : '-- VISUAL --'
    indicators.set(key, { mode, handle: editor.showStatusMessage(message) })
  } catch (error) {
    log('indicator failed', error)
  }
}

export function clearIndicators(): void {
  for (const { handle } of indicators.values()) handle.dispose()
  indicators.clear()
}
