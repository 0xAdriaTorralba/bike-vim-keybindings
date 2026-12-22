import { AppExtensionContext, CommandAction, CommandContext, Disposable, KeyEvent, OutlineEditor, Row } from 'bike/app'
import { NORMAL_BINDINGS, VISUAL_BINDINGS } from './keymap'
import {
  Block,
  blockOf,
  down,
  firstVisible,
  lastVisible,
  nthVisible,
  rangeOf,
  selectRange,
  up,
  visibleFirstChild,
  visibleParent,
} from './motions'
import { KeyParser, ParsedCommand } from './parser'
import { change, insertCaret, openRow, paste, remove, replaceWithRegister, yank } from './operators'
import {
  clearIndicators,
  enterVisual,
  exitVisual,
  indicatorEnabled,
  isVisual,
  isVisualActive,
  keybindingsEnabled,
  loadSettings,
  log,
  modeOf,
  refreshIndicator,
  setIndicatorEnabled,
  setKeybindingsEnabled,
  setRequest,
  syncVisual,
  takeRequest,
} from './state'

const PRIORITY = 100

export async function activate(context: AppExtensionContext) {
  loadSettings()
  context['commands'] = bike.commands.addCommands({ commands: commands() })
  // Tests share this context. Key presses cannot be synthesized, so they feed
  // keys to the same functions the key handlers call.
  context['vim'] = { handleBlockKey, handleTextKey, modeOf }

  installKeyHandlers()
  observeEditors()

  log(`activated on Bike ${bike.version} (${bike.build}), api ${bike.apiVersion}`)
}

// MARK: - Keys
//
// One handler per Bike keymap. Block mode feeds the parser with the normal or
// the visual table, so `y` can be an operator prefix (`yy`, `yj`) in one and a
// single key in the other. Text mode only adds `ctrl-w`.

type Key = Pick<KeyEvent, 'key' | 'editor' | 'selection'>

const parser = new KeyParser()
let parserOwner = ''
let keyHandlers: Disposable[] = []

function installKeyHandlers(): void {
  for (const handler of keyHandlers) handler.dispose()
  keyHandlers = []
  parser.reset()
  if (!keybindingsEnabled()) return
  keyHandlers = [
    bike.keybindings.addKeyHandler({ keymap: 'block-mode', priority: PRIORITY, handle: guardKey(handleBlockKey) }),
    bike.keybindings.addKeyHandler({ keymap: 'text-mode', priority: PRIORITY, handle: guardKey(handleTextKey) }),
  ]
}

function guardKey(handle: (event: Key) => boolean): (event: Key) => boolean {
  return (event) => {
    try {
      return handle(event)
    } catch (error) {
      parser.reset()
      console.error(`[Vim] key ${event.key} failed:`, error)
      return true
    }
  }
}

function handleBlockKey({ key, editor, selection }: Key): boolean {
  syncVisual()
  const visual = isVisual(editor)
  // A half-typed command does not carry over to another editor or mode.
  const owner = `${editor.id} ${visual}`
  if (owner !== parserOwner) parser.reset()
  parserOwner = owner

  const result = parser.feed(key, visual ? VISUAL_BINDINGS : NORMAL_BINDINGS)
  if (result.type === 'run') perform(result.command, { editor, selection: selection ?? editor.selection })
  return result.type !== 'pass'
}

function handleTextKey({ key, editor, selection }: Key): boolean {
  parser.reset()
  if (key !== 'control-w') return false
  bike.commands.performCommand('text:delete-word-backward', { editor, selection: selection ?? editor.selection })
  return true
}

let lastChange: ParsedCommand | undefined

function perform(command: ParsedCommand, context: CommandContext): void {
  const { binding, count, register } = command
  if (binding.repeat === 'record') lastChange = command
  else if (binding.repeat === 'clear') lastChange = undefined

  const times = binding.times ? Math.min(count ?? 1, 100) : 1
  setRequest({ count, register })
  try {
    for (let i = 0; i < times; i++) {
      const selection = i === 0 ? context.selection : context.editor?.selection
      if (!bike.commands.performCommand(binding.command, { ...context, selection })) break
    }
  } finally {
    takeRequest()
  }
}

/** `.`: perform the last change again; a new count replaces the recorded one. */
function repeatLastChange(context: CommandContext): boolean {
  const { count } = takeRequest()
  if (!lastChange) {
    context.editor?.showStatusMessage('Vim: nothing to repeat', 2000)
    return true
  }
  perform({ ...lastChange, count: count ?? lastChange.count }, context)
  return true
}

// MARK: - Editors

function observeEditors(): void {
  let selectionObserver: Disposable | undefined
  bike.observeFrontmostOutlineEditor((editor) => {
    selectionObserver?.dispose()
    selectionObserver = undefined
    if (!editor) return
    // Visual mode is tied to one editor; switching editors ends it.
    if (isVisualActive() && !isVisual(editor)) exitVisual()
    selectionObserver = editor.observeSelection((selection) => refreshIndicator(editor, selection), 100)
    refreshIndicator(editor)
  })
}

// MARK: - Commands

type Motion = (editor: OutlineEditor, block: Block, count: number | undefined) => Row

const nextRow: Motion = (editor, block, count) => down(editor, block.head, count ?? 1)
const prevRow: Motion = (editor, block, count) => up(editor, block.head, count ?? 1)
const firstRow: Motion = (editor, block, count) =>
  count ? nthVisible(editor, block.head, count) : firstVisible(editor, block.head)
const lastRow: Motion = (editor, block, count) =>
  count ? nthVisible(editor, block.head, count) : lastVisible(editor, block.head)

function commands(): Record<string, CommandAction> {
  const table: Record<string, CommandAction> = {
    // Motions
    'vim:move-down': (context) => motion(context, nextRow),
    'vim:move-up': (context) => motion(context, prevRow),
    'vim:goto-first': (context) => motion(context, firstRow),
    'vim:goto-last': (context) => motion(context, lastRow),
    'vim:extend-down': (context) => extend(context, nextRow),
    'vim:extend-up': (context) => extend(context, prevRow),
    'vim:move-left': moveLeft,
    'vim:move-right': moveRight,

    // Folding and hoisting
    'vim:fold-open': (context) => fold(context, 'expand'),
    'vim:fold-close': (context) => fold(context, 'collapse'),
    'vim:fold-toggle': (context) => fold(context, 'toggle'),
    'vim:focus-in': (context) =>
      withBlock(context, ({ editor, head }) => {
        editor.focusIn(head)
        return true
      }),
    'vim:focus-out': (context) =>
      withBlock(context, ({ editor }) => {
        editor.focusOut()
        return true
      }),

    // Operators. `dd`/`yy` act on the selection (count = more rows down);
    // the motion forms extend from the head first, like vim.
    'vim:yank': (context) => operate(context, 'yank', (editor, block, count) => down(editor, block.head, (count ?? 1) - 1)),
    'vim:.yank-down': (context) => operate(context, 'yank', nextRow, true),
    'vim:.yank-up': (context) => operate(context, 'yank', prevRow, true),
    'vim:.yank-to-first': (context) => operate(context, 'yank', firstRow),
    'vim:.yank-to-last': (context) => operate(context, 'yank', lastRow),
    'vim:delete': (context) => operate(context, 'delete', (editor, block, count) => down(editor, block.head, (count ?? 1) - 1)),
    'vim:.delete-down': (context) => operate(context, 'delete', nextRow, true),
    'vim:.delete-up': (context) => operate(context, 'delete', prevRow, true),
    'vim:.delete-to-first': (context) => operate(context, 'delete', firstRow),
    'vim:.delete-to-last': (context) => operate(context, 'delete', lastRow),
    'vim:change': (context) => operate(context, 'change', (editor, block, count) => down(editor, block.head, (count ?? 1) - 1)),
    'vim:.change-down': (context) => operate(context, 'change', nextRow, true),
    'vim:.change-up': (context) => operate(context, 'change', prevRow, true),
    'vim:.indent': (context) => shift(context, 'row:indent-branch'),
    'vim:.outdent': (context) => shift(context, 'row:outdent-branch'),
    'vim:repeat': repeatLastChange,

    // Registers
    'vim:paste-below': (context) =>
      withBlock(context, ({ editor, head, register }, count) => paste(editor, head, false, count ?? 1, register)),
    'vim:paste-above': (context) =>
      withBlock(context, ({ editor, head, register }, count) => paste(editor, head, true, count ?? 1, register)),

    // Insert mode
    'vim:insert': (context) => withBlock(context, ({ editor, head }) => leaveVisualThen(insertCaret(editor, head, false))),
    'vim:append': (context) => withBlock(context, ({ editor, head }) => leaveVisualThen(insertCaret(editor, head, true))),
    'vim:open-below': (context) => withBlock(context, ({ editor, head }) => leaveVisualThen(openRow(editor, head, true))),
    'vim:open-above': (context) => withBlock(context, ({ editor, head }) => leaveVisualThen(openRow(editor, head, false))),

    // Visual mode
    'vim:visual': (context) =>
      withBlock(context, ({ editor, selection, head }) => {
        if (isVisual(editor)) {
          exitVisual()
          editor.selectRows(head)
        } else {
          if (selection.type !== 'block') editor.selectRows(head)
          enterVisual(editor)
        }
        return true
      }),
    'vim:.visual-yank': (context) =>
      withVisualBlock(context, ({ editor, selection, register }) => {
        const range = rangeOf(selection)
        if (!range) return true
        yank(range.cover, register)
        exitVisual()
        editor.selectRows(range.start)
        return true
      }),
    'vim:.visual-delete': (context) =>
      withVisualBlock(context, ({ editor, selection, register }) => {
        const range = rangeOf(selection)
        if (!range) return true
        yank(range.cover, register)
        remove(editor, range)
        exitVisual()
        return true
      }),
    'vim:.visual-change': (context) =>
      withVisualBlock(context, ({ editor, selection, register }) => {
        const range = rangeOf(selection)
        if (!range) return true
        change(editor, range, register)
        exitVisual()
        return true
      }),
    'vim:.visual-paste': (context) =>
      withVisualBlock(context, ({ editor, selection, register }) => {
        const range = rangeOf(selection)
        if (!range) return true
        replaceWithRegister(editor, range, register)
        exitVisual()
        return true
      }),

    // Modes
    'vim:normal-mode': (context) => {
      const editor = context.editor
      if (!editor) return false
      exitVisual()
      const selection = context.selection ?? editor.selection
      if (!selection) return false
      editor.selectRows(selection.type === 'block' ? selection.detail.headRow : selection.row)
      return true
    },

    // Settings
    'vim:toggle-keybindings': (context) => {
      const enabled = !keybindingsEnabled()
      setKeybindingsEnabled(enabled)
      exitVisual()
      installKeyHandlers()
      context.editor?.showStatusMessage(`Vim keybindings ${enabled ? 'on' : 'off'}`, 2000)
      return true
    },
    'vim:toggle-mode-indicator': (context) => {
      const enabled = !indicatorEnabled()
      setIndicatorEnabled(enabled)
      clearIndicators()
      if (context.editor) refreshIndicator(context.editor)
      context.editor?.showStatusMessage(`Vim mode indicator ${enabled ? 'on' : 'off'}`, 2000)
      return true
    },
  }

  const guarded: Record<string, CommandAction> = {}
  for (const [name, action] of Object.entries(table)) guarded[name] = guard(name, action)
  return guarded
}

/** Never let an exception fall through to Bike as an unhandled key. */
function guard(name: string, action: CommandAction): CommandAction {
  return (context) => {
    try {
      const result = action(context)
      if (context.editor) refreshIndicator(context.editor)
      return result
    } catch (error) {
      console.error(`[Vim] ${name} failed:`, error)
      return true
    }
  }
}

// MARK: - Command helpers

/** Run `body` with the block selection and the count and register typed before the command. */
function withBlock(context: CommandContext, body: (block: Block, count: number | undefined) => boolean): boolean {
  syncVisual()
  const block = blockOf(context)
  const { count, register } = takeRequest()
  if (!block) return false
  return body({ ...block, register }, count)
}

/**
 * Visual-only commands: if visual mode is not actually on for this editor
 * (it ended behind the extension's back), do nothing.
 */
function withVisualBlock(context: CommandContext, body: (block: Block) => boolean): boolean {
  return withBlock(context, (block) => {
    if (!isVisual(block.editor)) {
      exitVisual()
      return true
    }
    return body(block)
  })
}

function select(block: Block, head: Row): void {
  if (isVisual(block.editor)) block.editor.selectRows(block.anchor, head)
  else block.editor.selectRows(head)
}

/** Move the cursor; in visual mode the selection extends instead. */
function motion(context: CommandContext, target: Motion): boolean {
  return withBlock(context, (block, count) => {
    select(block, target(block.editor, block, count))
    return true
  })
}

/** Extend the selection from its anchor (`J` / `K`). */
function extend(context: CommandContext, target: Motion): boolean {
  return withBlock(context, (block, count) => {
    block.editor.selectRows(block.anchor, target(block.editor, block, count))
    return true
  })
}

/** `h`: collapse, or go to the parent once there is nothing left to collapse. */
function moveLeft(context: CommandContext): boolean {
  return withBlock(context, (block, count) => {
    const { editor } = block
    let row = block.head
    for (let i = 0; i < (count ?? 1); i++) {
      if (row.firstChild && editor.isExpanded(row)) {
        editor.collapse([row])
      } else {
        const parent = visibleParent(editor, row)
        if (!parent) break
        row = parent
      }
    }
    select(block, row)
    return true
  })
}

/** `l`: expand, or go to the first child once expanded. */
function moveRight(context: CommandContext): boolean {
  return withBlock(context, (block, count) => {
    const { editor } = block
    let row = block.head
    for (let i = 0; i < (count ?? 1); i++) {
      if (row.firstChild && editor.isCollapsed(row)) {
        editor.expand([row])
      } else {
        const child = visibleFirstChild(editor, row)
        if (!child) break
        row = child
      }
    }
    select(block, row)
    return true
  })
}

function fold(context: CommandContext, action: 'expand' | 'collapse' | 'toggle'): boolean {
  return withBlock(context, ({ editor, selection, head }) => {
    const rows = selection.type === 'block' ? selection.rows : [head]
    if (action === 'toggle') {
      if (editor.isCollapsed(head)) editor.expand(rows)
      else editor.collapse(rows)
    } else if (action === 'expand') {
      editor.expand(rows)
    } else {
      editor.collapse(rows)
    }
    return true
  })
}

/**
 * Operator + motion: extend the selection from the anchor to the motion's
 * target, then yank / delete / change the rows it covers. With `mustMove`
 * (`dj`, `yk`, …) a motion that cannot move does nothing, as in vim.
 */
function operate(context: CommandContext, op: 'yank' | 'delete' | 'change', target: Motion, mustMove = false): boolean {
  return withBlock(context, (block, count) => {
    const { editor } = block
    const head = target(editor, block, count)
    if (mustMove && head.id === block.head.id) return true
    const range = selectRange(editor, block.anchor, head)
    if (!range) return true
    switch (op) {
      case 'yank':
        yank(range.cover, block.register)
        editor.selectRows(block.anchor, block.head)
        break
      case 'delete':
        yank(range.cover, block.register)
        remove(editor, range)
        break
      case 'change':
        change(editor, range, block.register)
        break
    }
    exitVisual()
    return true
  })
}

/** `>>` / `<<`: shift the selected rows (count = more rows down), then restore the selection. */
function shift(context: CommandContext, command: string): boolean {
  return withBlock(context, ({ editor, anchor, head }, count) => {
    editor.selectRows(anchor, down(editor, head, (count ?? 1) - 1))
    bike.commands.performCommand(command, { editor, selection: editor.selection })
    editor.selectRows(anchor, head)
    return true
  })
}

function leaveVisualThen(result: boolean): boolean {
  exitVisual()
  return result
}
