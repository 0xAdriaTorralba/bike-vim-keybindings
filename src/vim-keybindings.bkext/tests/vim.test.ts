import { Outline, OutlineEditor, Row } from 'bike/app'
import { NORMAL_BINDINGS, VISUAL_BINDINGS } from '../app/keymap'
import { KeyParser } from '../app/parser'

// Key presses cannot be synthesized, so `press` feeds keys to the function
// Bike's key handler calls (shared through `context`). `run` performs a command
// through `bike.commands.performCommand`, as the command palette would.

type Mode = 'normal' | 'insert' | 'visual'
type Key = { key: string; editor: OutlineEditor }
type Vim = {
  handleBlockKey(event: Key): boolean
  handleTextKey(event: Key): boolean
  modeOf(editor: OutlineEditor): Mode
}

function vim(): Vim {
  const hook = (context as unknown as Record<string, unknown>)['vim'] as Vim | undefined
  if (!hook) throw new Error('extension is not active (Bike without an active license does not load extensions)')
  return hook
}

/** Press space-separated keys; returns whether the last one was consumed. */
function press(keys: string, editor: OutlineEditor): boolean {
  let consumed = false
  for (const key of keys.split(' ')) {
    const text = editor.selection && editor.selection.type !== 'block'
    consumed = text ? vim().handleTextKey({ key, editor }) : vim().handleBlockKey({ key, editor })
  }
  return consumed
}

function mode(editor: OutlineEditor): Mode {
  return vim().modeOf(editor)
}

type Fixture = { a: Row; a1: Row; a1a: Row; a2: Row; b: Row; c: Row }

function run(command: string, editor: OutlineEditor): boolean | undefined {
  return bike.commands.performCommand(command, { editor, selection: editor.selection })
}

/**
 * A (heading, @done)
 *   A1 (collapsed)
 *     A1a
 *   A2
 * B
 * C
 *
 * Visible order: A, A1, A2, B, C.
 */
function fixture(editor: OutlineEditor): Fixture {
  const outline = editor.outline
  const rows = outline.transaction({ label: 'fixture' }, () => {
    const [a, b, c] = outline.insertRows([{ type: 'heading', text: 'A' }, { text: 'B' }, { text: 'C' }], outline.root)
    a.setAttribute('done', '')
    const [a1, a2] = outline.insertRows(['A1', 'A2'], a)
    const [a1a] = outline.insertRows(['A1a'], a1)
    return { a, a1, a1a, a2, b, c }
  }) as Fixture
  editor.collapse([rows.a1])
  return rows
}

/** A fresh test outline with the fixture in it. */
function fresh(): { editor: OutlineEditor; f: Fixture } {
  const editor = bike.testEditor()
  return { editor, f: fixture(editor) }
}

function selectedRow(editor: OutlineEditor): string {
  return editor.selection?.row.text.string ?? '(none)'
}

function selectedRows(editor: OutlineEditor): string[] {
  const selection = editor.selection
  return selection?.type === 'block' ? selection.rows.map((row) => row.text.string) : []
}

function topLevel(editor: OutlineEditor): string[] {
  return editor.outline.root.children.map((row) => row.text.string)
}

/** The block selection's anchor and head, or a failure. */
function block(editor: OutlineEditor): { anchor: Row; head: Row } {
  const selection = editor.selection
  if (!selection || selection.type !== 'block') throw new Error(`expected a block selection, got ${selection?.type}`)
  return { anchor: selection.detail.anchorRow, head: selection.detail.headRow }
}

/** The caret selection's row and offset, or a failure. */
function caret(editor: OutlineEditor): { row: Row; char: number } {
  const selection = editor.selection
  if (!selection || selection.type !== 'caret') throw new Error(`expected a caret selection, got ${selection?.type}`)
  return { row: selection.row, char: selection.detail.char }
}

describe('vim: fixture sanity', () => {
  let editor: OutlineEditor
  let f: Fixture

  it('lays out the rows as documented', () => {
    ;({ editor, f } = fresh())
    assert.equal(topLevel(editor).join(','), 'A,B,C')
    assert.equal(f.a.children.length, 2)
    assert(editor.isCollapsed(f.a1), 'A1 should be collapsed')
    assert(!editor.isFocused(f.a1a), 'A1a should be hidden')
    assert.equal(editor.nextFocused(f.a1)?.text.string, 'A2')
  })

  it('Outline copies drop children unless they are listed too', () => {
    const copy = new Outline([f.a])
    const root = copy.root.firstChild!
    assert.equal(root.text.string, 'A')
    assert.equal(root.type, 'heading')
    assert.equal(root.getAttribute('done'), '')
    assert.equal(root.children.length, 0)
    const branch = new Outline(f.a.descendantsWithSelf).root
    assert.equal(branch.children.length, 1)
    assert.equal(branch.firstChild!.children.map((row) => row.text.string).join(','), 'A1,A2')
    assert.equal(branch.firstChild!.firstChild!.firstChild!.text.string, 'A1a')
  })

  it('registers its commands with Bike', () => {
    assert(bike.commands.toString().includes('vim:move-down'), 'command should be registered')
    editor.selectRows(f.a)
    assert.equal(run('vim:move-down', editor), true)
    assert.equal(selectedRow(editor), 'A1')
  })

  it('binds only commands that exist', () => {
    const commands = new Set(bike.commands.toString().split('\n').map((line) => line.trim()))
    for (const { command } of [...NORMAL_BINDINGS, ...VISUAL_BINDINGS]) {
      assert(commands.has(command), `${command} should be registered`)
    }
  })
})

describe('vim: key parser', () => {
  const parse = (keys: string, bindings = NORMAL_BINDINGS): string => {
    const parser = new KeyParser()
    let last = ''
    for (const key of keys.split(' ')) {
      const result = parser.feed(key, bindings)
      last = result.type
      if (result.type === 'run') {
        const { binding, count, register } = result.command
        last = [binding.vim, count, register].filter((part) => part !== undefined).join(' ')
      }
    }
    return parser.pending ? `${last} pending` : last
  }

  it('reads counts before and inside an operator', () => {
    assert.equal(parse('3 j'), 'j 3')
    assert.equal(parse('1 0 j'), 'j 10')
    assert.equal(parse('d 3 j'), 'dj 3')
    assert.equal(parse('2 d 3 j'), 'dj 6')
    assert.equal(parse('d 1 0 d'), 'dd 10')
    assert.equal(parse('d 2 g g'), 'dgg 2')
    assert.equal(parse('9 9 9 9 9 j'), 'j 9999')
  })

  it('does not read a leading 0, or a digit after g or z, as a count', () => {
    assert.equal(parse('0'), 'pass')
    assert.equal(parse('d 0'), 'consumed')
    assert.equal(parse('g 3'), 'consumed')
    assert.equal(parse('z 3'), 'consumed')
  })

  it('reads registers before or after the count', () => {
    assert.equal(parse('shift-" a y y'), 'yy a')
    assert.equal(parse('" a 3 y y'), 'yy 3 a')
    assert.equal(parse('3 " a y y'), 'yy 3 a')
    assert.equal(parse('" shift-a y y'), 'yy A')
    assert.equal(parse('" " p'), 'p "')
    assert.equal(parse('" 1'), 'consumed')
  })

  it('accepts shifted symbols in either spelling', () => {
    assert.equal(parse('shift-> shift->'), '>>')
    assert.equal(parse('> >'), '>>')
    assert.equal(parse('shift-/'), '/')
    assert.equal(parse('shift-2'), 'pass')
  })

  it('cancels on an unknown key, and lets shortcuts through', () => {
    assert.equal(parse('d x'), 'consumed')
    assert.equal(parse('d x j'), 'j')
    assert.equal(parse('3 command-s'), 'pass')
    assert.equal(parse('d command-s j'), 'j')
    assert.equal(parse('3 escape'), 'Esc')
    assert.equal(parse('q'), 'pass')
    assert.equal(parse('down'), 'pass')
    assert.equal(parse('d'), 'consumed pending')
  })

  it('uses single-key operators in visual mode', () => {
    assert.equal(parse('" b y', VISUAL_BINDINGS), 'y b')
    assert.equal(parse('2 j', VISUAL_BINDINGS), 'j 2')
  })
})

describe('vim: motions', () => {
  let editor: OutlineEditor
  let f: Fixture

  it('j moves to the next visible row, skipping collapsed children', () => {
    ;({ editor, f } = fresh())
    editor.selectRows(f.a)
    run('vim:move-down', editor)
    assert.equal(selectedRow(editor), 'A1')
    run('vim:move-down', editor)
    assert.equal(selectedRow(editor), 'A2')
    run('vim:move-down', editor)
    assert.equal(selectedRow(editor), 'B')
  })

  it('k moves to the previous visible row', () => {
    run('vim:move-up', editor)
    assert.equal(selectedRow(editor), 'A2')
  })

  it('j and k stop at the ends', () => {
    editor.selectRows(f.a)
    run('vim:move-up', editor)
    assert.equal(selectedRow(editor), 'A')
    editor.selectRows(f.c)
    run('vim:move-down', editor)
    assert.equal(selectedRow(editor), 'C')
  })

  it('a count repeats the motion (3j)', () => {
    editor.selectRows(f.a)
    press('3 j', editor)
    assert.equal(selectedRow(editor), 'B')
  })

  it('multi-digit counts work and clamp (12k)', () => {
    editor.selectRows(f.c)
    press('1 2 k', editor)
    assert.equal(selectedRow(editor), 'A')
  })

  it('0 without a pending count is not a count', () => {
    assert.equal(press('0', editor), false)
    editor.selectRows(f.a)
    run('vim:move-down', editor)
    assert.equal(selectedRow(editor), 'A1')
  })

  it('a count is consumed by the command that follows it', () => {
    editor.selectRows(f.a)
    press('2 j', editor)
    assert.equal(selectedRow(editor), 'A2')
    run('vim:move-down', editor)
    assert.equal(selectedRow(editor), 'B', 'second j should move one row')
  })

  it('G goes to the last visible row, gg to the first', () => {
    editor.selectRows(f.a2)
    run('vim:goto-last', editor)
    assert.equal(selectedRow(editor), 'C')
    run('vim:goto-first', editor)
    assert.equal(selectedRow(editor), 'A')
  })

  it('NG and Ngg go to visible row N', () => {
    editor.selectRows(f.c)
    press('2 shift-g', editor)
    assert.equal(selectedRow(editor), 'A1')
    press('4 g g', editor)
    assert.equal(selectedRow(editor), 'B')
  })

  it('J and K extend the selection from its anchor', () => {
    editor.selectRows(f.b)
    run('vim:extend-down', editor)
    assert.equal(selectedRows(editor).join(','), 'B,C')
    assert.equal(block(editor).anchor.text.string, 'B')
    assert.equal(block(editor).head.text.string, 'C')
    run('vim:extend-up', editor)
    assert.equal(selectedRows(editor).join(','), 'B')
  })

  it('Escape collapses a multi-row selection to its head and clears the count', () => {
    editor.selectRows(f.a, f.a1)
    assert.equal(press('2 escape', editor), true)
    assert.equal(selectedRows(editor).join(','), 'A1')
    run('vim:move-down', editor)
    assert.equal(selectedRow(editor), 'A2', 'the count should have been cleared')
  })
})

describe('vim: folding and hoisting', () => {
  let editor: OutlineEditor
  let f: Fixture

  it('h collapses an expanded row with children and stays on it', () => {
    ;({ editor, f } = fresh())
    editor.selectRows(f.a)
    run('vim:move-left', editor)
    assert(editor.isCollapsed(f.a))
    assert.equal(selectedRow(editor), 'A')
  })

  it('h on a top-level row with nothing to collapse stays put', () => {
    run('vim:move-left', editor)
    assert.equal(selectedRow(editor), 'A')
  })

  it('l expands a collapsed row and stays on it', () => {
    run('vim:move-right', editor)
    assert(editor.isExpanded(f.a))
    assert.equal(selectedRow(editor), 'A')
  })

  it('l on an expanded row moves to its first child', () => {
    run('vim:move-right', editor)
    assert.equal(selectedRow(editor), 'A1')
  })

  it('h on a child without expanded children moves to the parent', () => {
    editor.selectRows(f.a2)
    run('vim:move-left', editor)
    assert.equal(selectedRow(editor), 'A')
  })

  it('l on a leaf does nothing', () => {
    editor.selectRows(f.c)
    run('vim:move-right', editor)
    assert.equal(selectedRow(editor), 'C')
  })

  it('za toggles, zc collapses, zo expands', () => {
    editor.selectRows(f.a)
    run('vim:fold-toggle', editor)
    assert(editor.isCollapsed(f.a))
    run('vim:fold-toggle', editor)
    assert(editor.isExpanded(f.a))
    run('vim:fold-close', editor)
    assert(editor.isCollapsed(f.a))
    run('vim:fold-open', editor)
    assert(editor.isExpanded(f.a))
  })

  it('L focuses in on the row and H focuses out', () => {
    editor.selectRows(f.a)
    run('vim:focus-in', editor)
    assert.equal(editor.focus.id, f.a.id)
    run('vim:focus-out', editor)
    assert.equal(editor.focus.id, editor.outline.root.id)
  })
})

describe('vim: register', () => {
  let editor: OutlineEditor
  let f: Fixture

  it('yy then p pastes the row with children, type and attributes after the selected row', () => {
    ;({ editor, f } = fresh())
    editor.selectRows(f.a)
    run('vim:yank', editor)
    assert.equal(selectedRow(editor), 'A', 'yank keeps the selection')
    editor.selectRows(f.c)
    run('vim:paste-below', editor)
    assert.equal(topLevel(editor).join(','), 'A,B,C,A')
    const pasted = editor.outline.root.lastChild!
    assert.equal(pasted.type, 'heading')
    assert.equal(pasted.getAttribute('done'), '')
    assert.equal(pasted.children.map((r) => r.text.string).join(','), 'A1,A2')
    assert.equal(pasted.firstChild!.firstChild!.text.string, 'A1a')
    assert.equal(editor.selection?.row.id, pasted.id, 'paste selects the pasted row')
  })

  it('P pastes before the selected row', () => {
    editor.selectRows(f.b)
    run('vim:paste-above', editor)
    assert.equal(topLevel(editor).join(','), 'A,A,B,C,A')
    assert.equal(editor.selection?.row.id, f.b.prevSibling!.id)
  })

  it('p pastes after the whole subtree, not inside it', () => {
    editor.selectRows(f.a)
    run('vim:paste-below', editor)
    assert.equal(f.a.nextSibling!.text.string, 'A')
    assert.equal(f.a.children.length, 2, 'A keeps its two children')
  })

  it('a count pastes that many times', () => {
    ;({ editor, f } = fresh())
    editor.selectRows(f.b)
    run('vim:yank', editor)
    editor.selectRows(f.c)
    press('3 p', editor)
    assert.equal(topLevel(editor).join(','), 'A,B,C,B,B,B')
  })

  it('the register outlives the editor', () => {
    ;({ editor, f } = fresh())
    editor.selectRows(f.c)
    run('vim:paste-above', editor)
    assert.equal(topLevel(editor).join(','), 'A,B,B,C')
  })

  it('yj yanks this row and the next and keeps the cursor', () => {
    ;({ editor, f } = fresh())
    editor.selectRows(f.a2)
    run('vim:.yank-down', editor)
    assert.equal(selectedRows(editor).join(','), 'A2')
    editor.selectRows(f.c)
    run('vim:paste-below', editor)
    assert.equal(topLevel(editor).join(','), 'A,B,C,A2,B')
  })

  it('yj on the last row does nothing', () => {
    ;({ editor, f } = fresh())
    editor.selectRows(f.a)
    run('vim:yank', editor)
    editor.selectRows(f.c)
    run('vim:.yank-down', editor)
    run('vim:paste-below', editor)
    assert.equal(topLevel(editor).join(','), 'A,B,C,A', 'the register should still hold A')
  })

  it('3yy yanks three rows', () => {
    ;({ editor, f } = fresh())
    editor.selectRows(f.a1)
    press('3 y y', editor)
    assert.equal(selectedRows(editor).join(','), 'A1', 'yank restores the selection')
    editor.selectRows(f.c)
    run('vim:paste-below', editor)
    assert.equal(topLevel(editor).join(','), 'A,B,C,A1,A2,B')
    assert.equal(editor.outline.root.children[3].firstChild!.text.string, 'A1a')
  })
})

describe('vim: delete', () => {
  let editor: OutlineEditor
  let f: Fixture

  it('dd deletes the row with its subtree and selects the next row', () => {
    ;({ editor, f } = fresh())
    editor.selectRows(f.a)
    run('vim:delete', editor)
    assert.equal(topLevel(editor).join(','), 'B,C')
    assert.equal(selectedRow(editor), 'B')
  })

  it('dd puts the deleted rows in the register', () => {
    run('vim:paste-above', editor)
    assert.equal(topLevel(editor).join(','), 'A,B,C')
    assert.equal(editor.outline.root.firstChild!.children.length, 2)
  })

  it('dd on the last row selects the previous row', () => {
    editor.selectRows(editor.outline.root.lastChild!)
    run('vim:delete', editor)
    assert.equal(topLevel(editor).join(','), 'A,B')
    assert.equal(selectedRow(editor), 'B')
  })

  it('undo restores a deleted row', () => {
    run('edit:undo', editor)
    assert.equal(topLevel(editor).join(','), 'A,B,C')
  })

  it('dd on the only row leaves one empty row selected', () => {
    editor = bike.testEditor()
    editor.outline.insertRows(['only'], editor.outline.root)
    editor.selectRows(editor.outline.root.firstChild!)
    run('vim:delete', editor)
    assert.equal(editor.outline.root.children.length, 1)
    assert.equal(selectedRow(editor), '')
  })

  it('2dd deletes two rows and selects the row after them', () => {
    ;({ editor, f } = fresh())
    editor.selectRows(f.a1)
    press('2 d d', editor)
    assert.equal(f.a.children.length, 0)
    assert.equal(selectedRow(editor), 'B')
  })

  it('dj on the last row does nothing', () => {
    ;({ editor, f } = fresh())
    editor.selectRows(f.c)
    run('vim:.delete-down', editor)
    assert.equal(topLevel(editor).join(','), 'A,B,C')
  })

  it('dk deletes this row and the previous one', () => {
    ;({ editor, f } = fresh())
    editor.selectRows(f.c)
    run('vim:.delete-up', editor)
    assert.equal(topLevel(editor).join(','), 'A')
    assert.equal(selectedRow(editor), 'A2')
  })

  it('dG deletes through the last visible row', () => {
    ;({ editor, f } = fresh())
    editor.selectRows(f.a2)
    run('vim:.delete-to-last', editor)
    assert.equal(topLevel(editor).join(','), 'A')
    assert.equal(f.a.children.map((r) => r.text.string).join(','), 'A1')
    assert.equal(selectedRow(editor), 'A1')
  })

  it('dgg from a child deletes its visible ancestors too, via the cover rows', () => {
    ;({ editor, f } = fresh())
    editor.selectRows(f.a2)
    run('vim:.delete-to-first', editor)
    assert.equal(topLevel(editor).join(','), 'B,C')
    assert.equal(selectedRow(editor), 'B')
  })

  it('dd on a multi-row selection deletes every selected row once', () => {
    ;({ editor, f } = fresh())
    editor.selectRows(f.a, f.b)
    run('vim:delete', editor)
    assert.equal(topLevel(editor).join(','), 'C')
    run('vim:paste-above', editor)
    assert.equal(topLevel(editor).join(','), 'A,B,C')
    assert.equal(editor.outline.root.firstChild!.children.length, 2, 'A was copied once, with its children')
  })
})

describe('vim: change', () => {
  let editor: OutlineEditor
  let f: Fixture

  it('cc clears the text, keeps type and children, and enters insert mode', () => {
    ;({ editor, f } = fresh())
    editor.selectRows(f.a)
    run('vim:change', editor)
    assert.equal(f.a.text.string, '')
    assert.equal(f.a.type, 'heading')
    assert.equal(f.a.children.length, 2)
    assert.equal(caret(editor).row.id, f.a.id, 'should be in insert mode on A')
    assert.equal(caret(editor).char, 0)
  })

  it('cc puts the old row in the register', () => {
    editor.selectRows(f.c)
    run('vim:paste-below', editor)
    assert.equal(editor.outline.root.lastChild!.text.string, 'A')
  })

  it('2cc replaces two rows with one empty row', () => {
    editor.selectRows(f.b)
    press('2 c c', editor)
    assert.equal(topLevel(editor).join(','), ',,A')
    assert.equal(caret(editor).row.id, f.b.id)
  })
})

describe('vim: insert mode', () => {
  let editor: OutlineEditor
  let f: Fixture

  it('i puts the caret at the start of the row', () => {
    ;({ editor, f } = fresh())
    editor.selectRows(f.b)
    run('vim:insert', editor)
    assert.equal(caret(editor).row.id, f.b.id)
    assert.equal(caret(editor).char, 0)
  })

  it('a puts the caret at the end of the row', () => {
    editor.selectRows(f.b)
    run('vim:append', editor)
    assert.equal(caret(editor).row.id, f.b.id)
    assert.equal(caret(editor).char, f.b.text.count)
  })

  it('Escape returns to a block selection on the same row', () => {
    assert.equal(run('vim:normal-mode', editor), true)
    assert.equal(editor.selection?.type, 'block')
    assert.equal(selectedRow(editor), 'B')
  })

  it('o below an expanded row opens its first child', () => {
    editor.selectRows(f.a)
    run('vim:open-below', editor)
    assert.equal(f.a.children.length, 3)
    assert.equal(f.a.firstChild!.text.string, '')
    assert.equal(caret(editor).row.id, f.a.firstChild!.id)
  })

  it('o below a leaf opens a sibling', () => {
    editor.selectRows(f.c)
    run('vim:open-below', editor)
    assert.equal(topLevel(editor).join(','), 'A,B,C,')
    assert.equal(caret(editor).row.id, editor.outline.root.lastChild!.id)
  })

  it('O opens a row above', () => {
    editor.selectRows(f.b)
    run('vim:open-above', editor)
    assert.equal(topLevel(editor).join(','), 'A,,B,C,')
    assert.equal(caret(editor).row.id, f.b.prevSibling!.id)
  })
})

describe('vim: keys', () => {
  let editor: OutlineEditor
  let f: Fixture

  it('d3j and 2d2j delete that many rows below too', () => {
    ;({ editor, f } = fresh())
    editor.outline.insertRows(['D', 'E', 'F', 'G', 'H'], editor.outline.root)
    editor.selectRows(f.b)
    press('d 2 j', editor)
    assert.equal(topLevel(editor).join(','), 'A,E,F,G,H')
    press('u', editor)
    editor.selectRows(f.b)
    press('2 d 2 j', editor)
    assert.equal(topLevel(editor).join(','), 'A,G,H')
  })

  it('cj changes this row and the next', () => {
    ;({ editor, f } = fresh())
    editor.selectRows(f.b)
    press('c j', editor)
    assert.equal(topLevel(editor).join(','), 'A,')
    assert.equal(mode(editor), 'insert')
  })

  it('named registers keep their rows, and the unnamed one follows the last yank', () => {
    ;({ editor, f } = fresh())
    editor.selectRows(f.b)
    press('" a y y', editor)
    editor.selectRows(f.c)
    press('y y', editor)
    press('" a p', editor)
    assert.equal(topLevel(editor).join(','), 'A,B,C,B')
    press('p', editor)
    assert.equal(topLevel(editor).join(','), 'A,B,C,B,C')
  })

  it('an uppercase register appends, children included', () => {
    ;({ editor, f } = fresh())
    editor.selectRows(f.b)
    press('" q y y', editor)
    editor.selectRows(f.a)
    press('" shift-q y y', editor)
    editor.selectRows(f.c)
    press('" q p', editor)
    assert.equal(topLevel(editor).join(','), 'A,B,C,B,A')
    assert.equal(editor.outline.root.lastChild!.children.length, 2)
  })

  it('visual d writes to a named register', () => {
    ;({ editor, f } = fresh())
    editor.selectRows(f.b)
    press('v j " r d', editor)
    assert.equal(topLevel(editor).join(','), 'A')
    editor.selectRows(f.a)
    press('" r p', editor)
    assert.equal(topLevel(editor).join(','), 'A,B,C')
  })

  it('. repeats a delete, and a new count replaces the old one', () => {
    ;({ editor, f } = fresh())
    editor.outline.insertRows(['D', 'E', 'F', 'G'], editor.outline.root)
    editor.selectRows(f.b)
    press('d d .', editor)
    assert.equal(topLevel(editor).join(','), 'A,D,E,F,G')
    press('3 .', editor)
    assert.equal(topLevel(editor).join(','), 'A,G')
  })

  it('. repeats a paste', () => {
    ;({ editor, f } = fresh())
    editor.selectRows(f.b)
    press('y y p . 2 .', editor)
    assert.equal(topLevel(editor).join(','), 'A,B,B,B,B,B,C')
  })

  it('. does not repeat an older delete after typing', () => {
    ;({ editor, f } = fresh())
    editor.selectRows(f.b)
    press('d d i', editor)
    editor.selectRows(f.c)
    press('.', editor)
    assert.equal(topLevel(editor).join(','), 'A,C')
  })

  it('>> and << take a count and keep the selection', () => {
    ;({ editor, f } = fresh())
    editor.selectRows(f.b)
    press('2 > >', editor)
    assert.equal(topLevel(editor).join(','), 'A')
    assert.equal(f.a.children.map((row) => row.text.string).join(','), 'A1,A2,B,C')
    assert.equal(selectedRows(editor).join(','), 'B')
    press('2 < <', editor)
    assert.equal(topLevel(editor).join(','), 'A,B,C')
  })

  it('>> moves a row with its children', () => {
    ;({ editor, f } = fresh())
    const [d] = editor.outline.insertRows(['D'], editor.outline.root, f.a)
    editor.selectRows(f.a)
    press('> >', editor)
    assert.equal(d.children.map((row) => row.text.string).join(','), 'A')
    assert.equal(f.a.children.map((row) => row.text.string).join(','), 'A1,A2')
    press('< <', editor)
    assert.equal(topLevel(editor).join(','), 'D,A,B,C')
  })

  it('a count repeats undo', () => {
    ;({ editor, f } = fresh())
    editor.selectRows(f.b)
    press('d d', editor)
    press('d d', editor)
    assert.equal(topLevel(editor).join(','), 'A')
    press('2 u', editor)
    assert.equal(topLevel(editor).join(','), 'A,B,C')
  })

  it('a pending key does not leak into the next mode', () => {
    ;({ editor, f } = fresh())
    editor.selectRows(f.b)
    press('d', editor)
    editor.selectCaret(f.b, 0)
    press('x', editor)
    editor.selectRows(f.b)
    press('d', editor)
    assert.equal(topLevel(editor).join(','), 'A,B,C')
    press('escape', editor)
  })

  it('ctrl-w deletes the word before the caret; other text keys are left to Bike', () => {
    ;({ editor, f } = fresh())
    f.b.text.replace([0, f.b.text.count], 'one two')
    editor.selectCaret(f.b, 7)
    assert.equal(press('control-w', editor), true)
    assert.equal(f.b.text.string.trimEnd(), 'one')
    assert.equal(press('w', editor), false)
  })
})

describe('vim: visual mode', () => {
  let editor: OutlineEditor
  let f: Fixture

  it('v enters visual mode', () => {
    ;({ editor, f } = fresh())
    assert.equal(mode(editor), 'normal')
    editor.selectRows(f.b)
    run('vim:visual', editor)
    assert.equal(mode(editor), 'visual')
  })

  it('j extends the selection in visual mode', () => {
    run('vim:move-down', editor)
    assert.equal(selectedRows(editor).join(','), 'B,C')
  })

  it('y yanks the selection, leaves visual mode and selects the first row', () => {
    run('vim:.visual-yank', editor)
    assert.equal(mode(editor), 'normal')
    assert.equal(selectedRows(editor).join(','), 'B')
    editor.selectRows(f.c)
    run('vim:paste-below', editor)
    assert.equal(topLevel(editor).join(','), 'A,B,C,B,C')
  })

  it('d deletes the selection and leaves visual mode', () => {
    editor.selectRows(f.b)
    run('vim:visual', editor)
    run('vim:move-down', editor)
    run('vim:.visual-delete', editor)
    assert.equal(topLevel(editor).join(','), 'A,B,C')
    assert.equal(mode(editor), 'normal')
  })

  it('v again leaves visual mode and collapses to the head row', () => {
    editor.selectRows(f.a)
    run('vim:visual', editor)
    run('vim:move-down', editor)
    run('vim:visual', editor)
    assert.equal(mode(editor), 'normal')
    assert.equal(selectedRows(editor).join(','), 'A1')
  })

  it('Escape leaves visual mode', () => {
    editor.selectRows(f.a)
    run('vim:visual', editor)
    run('vim:normal-mode', editor)
    assert.equal(mode(editor), 'normal')
    assert.equal(selectedRows(editor).join(','), 'A')
  })

  it('c replaces the selection with one empty row in insert mode', () => {
    ;({ editor, f } = fresh())
    editor.selectRows(f.b)
    run('vim:visual', editor)
    run('vim:move-down', editor)
    run('vim:.visual-change', editor)
    assert.equal(topLevel(editor).join(','), 'A,')
    assert.equal(caret(editor).row.text.string, '')
    assert.equal(mode(editor), 'insert')
  })

  it('p replaces the selection with the register and yanks the replaced rows', () => {
    ;({ editor, f } = fresh())
    editor.selectRows(f.a)
    run('vim:yank', editor)
    editor.selectRows(f.b)
    run('vim:visual', editor)
    run('vim:move-down', editor)
    run('vim:.visual-paste', editor)
    assert.equal(topLevel(editor).join(','), 'A,A')
    assert.equal(editor.outline.root.lastChild!.children.length, 2)
    editor.selectRows(editor.outline.root.lastChild!)
    run('vim:paste-below', editor)
    assert.equal(topLevel(editor).join(','), 'A,A,B,C')
  })

  it('leaving block mode ends visual mode', async () => {
    ;({ editor, f } = fresh())
    editor.selectRows(f.b)
    run('vim:visual', editor)
    assert.equal(mode(editor), 'visual')
    editor.selectCaret(f.b, 0)
    await new Promise((resolve) => setTimeout(resolve, 500))
    editor.selectRows(f.b)
    assert.equal(mode(editor), 'normal', 'visual mode should be over after entering text mode')
  })
})

describe('vim: settings', () => {
  it('bike.defaults round-trips a false value', () => {
    bike.defaults.set('probe', false)
    assert.equal(bike.defaults.get('probe'), false)
    bike.defaults.delete('probe')
  })

  it('toggling the keybindings persists the setting', () => {
    const editor = bike.testEditor()
    try {
      run('vim:toggle-keybindings', editor)
      assert.equal(bike.defaults.get('enabled'), false, 'setting should be persisted as off')
    } finally {
      run('vim:toggle-keybindings', editor)
    }
    assert.equal(bike.defaults.get('enabled'), true, 'setting should be persisted as on')
  })
})
