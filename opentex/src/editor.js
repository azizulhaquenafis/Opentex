import { EditorState, Compartment, Prec } from '@codemirror/state'
import {
  EditorView,
  keymap,
  lineNumbers,
  highlightActiveLine,
  highlightActiveLineGutter,
} from '@codemirror/view'
import {
  defaultKeymap,
  history,
  historyKeymap,
  indentWithTab,
  undo,
  redo,
} from '@codemirror/commands'
import { searchKeymap, openSearchPanel } from '@codemirror/search'
import {
  StreamLanguage,
  HighlightStyle,
  syntaxHighlighting,
  bracketMatching,
  foldGutter,
  foldKeymap,
} from '@codemirror/language'
import { tags } from '@lezer/highlight'
import { autoFixAndFormatLatex, cleanRawPaste } from './latex-autofix.js'

const latex = StreamLanguage.define({
  token(stream) {
    if (stream.match(/%.*/)) return 'comment'
    if (stream.match(/\\(?:begin|end)\b/)) return 'controlKeyword'
    if (stream.match(/\\(?:documentclass|usepackage|input|include|section|subsection|subsubsection|chapter|part|title|author|date|maketitle|caption|label|ref|cite|includegraphics)\*?\b/))
      return 'definitionKeyword'
    if (stream.match(/\\(?:[a-zA-Z@]+\*?|.)/)) return 'keyword'
    if (stream.match(/[{}\[\]]/)) return 'bracket'
    if (stream.match(/\$\$|\$|\^|_|&/)) return 'operator'
    if (stream.match(/\d+(?:\.\d+)?(?:mm|cm|pt|em|ex|in|px|%)?/))
      return 'number'
    stream.next()
    return null
  },
})

// Exact Overleaf Light syntax palette
const lightHighlight = syntaxHighlighting(
  HighlightStyle.define([
    { tag: tags.comment, color: '#5c8a58', fontStyle: 'italic' },
    { tag: tags.controlKeyword, color: '#7c3aed', fontWeight: '600' },
    { tag: tags.definitionKeyword, color: '#0550ae', fontWeight: '600' },
    { tag: tags.keyword, color: '#0550ae' },
    { tag: tags.bracket, color: '#0a7c59' },
    { tag: tags.operator, color: '#b45309' },
    { tag: tags.number, color: '#0f766e' },
  ]),
)

// Overleaf Dark syntax palette
const darkHighlight = syntaxHighlighting(
  HighlightStyle.define([
    { tag: tags.comment, color: '#7fb07a', fontStyle: 'italic' },
    { tag: tags.controlKeyword, color: '#c084fc', fontWeight: '600' },
    { tag: tags.definitionKeyword, color: '#60a5fa', fontWeight: '600' },
    { tag: tags.keyword, color: '#7dd3fc' },
    { tag: tags.bracket, color: '#5eead4' },
    { tag: tags.operator, color: '#fbbf24' },
    { tag: tags.number, color: '#f9a8d4' },
  ]),
)

const CLOSE_PAIRS = { '{': '}', '[': ']', '(': ')', '$': '$' }

function autoCloseExt(enabled) {
  if (!enabled) return []
  return EditorView.inputHandler.of((view, from, to, text) => {
    if (text.length !== 1) return false
    const closing = CLOSE_PAIRS[text]
    const nextChar = view.state.doc.sliceString(to, to + 1)

    // Skip over existing closing bracket/dollar if typed
    if (
      (text === '}' || text === ']' || text === ')' || text === '$') &&
      from === to &&
      nextChar === text
    ) {
      if (text !== '$' || nextChar === '$') {
        view.dispatch({ selection: { anchor: to + 1 } })
        return true
      }
    }

    if (!closing) return false

    // Don't double-insert $ right after another $
    if (text === '$' && from === to) {
      const prevChar = view.state.doc.sliceString(Math.max(0, from - 1), from)
      if (prevChar === '\\') return false
    }

    if (from !== to) {
      const selected = view.state.doc.sliceString(from, to)
      view.dispatch({
        changes: { from, to, insert: text + selected + closing },
        selection: { anchor: from + 1, head: to + 1 },
      })
      return true
    }

    view.dispatch({
      changes: { from, to, insert: text + closing },
      selection: { anchor: from + 1 },
    })
    return true
  })
}

export function makeEditor(parent, callbacks) {
  const { onChange, onPosition, onSaveCompile, onAutoFix, getProjectFiles } =
    callbacks
  const numComp = new Compartment()
  const wrapComp = new Compartment()
  const themeComp = new Compartment()
  const autoCloseComp = new Compartment()

  let currentOpts = {
    numbers: true,
    wordWrap: true,
    theme: 'light',
    autoCloseBrackets: true,
  }
  let current = null

  function formatCurrentDoc(view) {
    if (!current || !/\.(tex|sty|cls)$/i.test(current)) return false
    const docText = view.state.doc.toString()
    const res = autoFixAndFormatLatex(docText, {
      projectFiles: getProjectFiles?.() || {},
      forceFormat: true,
    })
    if (res.changed) {
      const prevHead = Math.min(view.state.selection.main.head, res.text.length)
      view.dispatch({
        changes: { from: 0, to: view.state.doc.length, insert: res.text },
        selection: { anchor: prevHead },
      })
      onAutoFix?.(res.notes.length ? res.notes : ['Formatted LaTeX source'])
    } else {
      onAutoFix?.(['Already cleanly formatted'])
    }
    view.focus()
    return true
  }

  const pasteHandler = EditorView.domEventHandlers({
    paste(event, view) {
      const raw = event.clipboardData?.getData('text/plain')
      if (!raw) return false

      const isLatexFile = !current || /\.(tex|sty|cls)$/i.test(current)
      const sel = view.state.selection.main

      // For non-LaTeX text files (like .bib), only clean markdown fences / invisible chars
      if (!isLatexFile) {
        const cleaned = cleanRawPaste(raw)
        if (!cleaned.notes.length && cleaned.text === raw) return false
        event.preventDefault()
        view.dispatch({
          changes: { from: sel.from, to: sel.to, insert: cleaned.text },
          selection: { anchor: sel.from + cleaned.text.length },
          scrollIntoView: true,
        })
        if (cleaned.notes.length) onAutoFix?.(cleaned.notes)
        return true
      }

      // Single-line plain paste without fences, LuaTeX preamble commands, or invisible junk -> let CodeMirror handle natively
      const looksSpecial =
        raw.includes('\n') ||
        raw.includes('\r') ||
        /```/.test(raw) ||
        /[\uFEFF\u200B\u200E\u200F\u2060\u00A0]/.test(raw) ||
        /\\(?:usepackage|babelprovide|babelfont|setmainfont|setsansfont|newfontfamily)\b/.test(
          raw,
        )
      if (!looksSpecial) return false

      event.preventDefault()

      const replacingAll = sel.from === 0 && sel.to === view.state.doc.length
      const hasDocClass = /\\documentclass\b/.test(raw)
      const line = view.state.doc.lineAt(sel.from)
      const beforeOnLine = line.text.slice(0, sel.from - line.from)
      const lineIndentMatch = line.text.match(/^([ \t]*)/)
      const baseIndent =
        replacingAll || hasDocClass
          ? ''
          : /^\s*$/.test(beforeOnLine)
            ? lineIndentMatch[1]
            : ''

      const res = autoFixAndFormatLatex(raw, {
        projectFiles: getProjectFiles?.() || {},
        baseIndent,
        forceFormat: replacingAll || hasDocClass,
      })

      let insertText = res.text
      // Avoid duplicating leading whitespace if cursor is already past indentation on the current line
      if (baseIndent && beforeOnLine === baseIndent && insertText.startsWith(baseIndent)) {
        insertText = insertText.slice(baseIndent.length)
      }

      view.dispatch({
        changes: { from: sel.from, to: sel.to, insert: insertText },
        selection: { anchor: sel.from + insertText.length },
        scrollIntoView: true,
      })

      if (res.notes.length) {
        onAutoFix?.(res.notes)
      }
      return true
    },
  })

  function wrapSel(view, before, after, placeholder = 'text') {
    const sel = view.state.selection.main
    const selected = view.state.doc.sliceString(sel.from, sel.to)
    const content = selected || placeholder
    const insert = before + content + after
    view.dispatch({
      changes: { from: sel.from, to: sel.to, insert },
      selection: {
        anchor: sel.from + before.length,
        head: sel.from + before.length + content.length,
      },
    })
    view.focus()
    return true
  }

  function toggleLineComments(view) {
    const { from, to } = view.state.selection.main
    const startLine = view.state.doc.lineAt(from).number
    const endLine = view.state.doc.lineAt(to).number
    const lines = []
    for (let n = startLine; n <= endLine; n++) {
      lines.push(view.state.doc.line(n))
    }
    const allCommented = lines.every((l) => /^\s*%/.test(l.text))
    const changes = lines.map((l) => {
      if (allCommented) {
        const m = l.text.match(/^(\s*)%\s?/)
        return { from: l.from + m[1].length, to: l.from + m[0].length, insert: '' }
      }
      return { from: l.from, to: l.from, insert: '% ' }
    })
    view.dispatch({ changes })
    view.focus()
    return true
  }

  const highPriorityKeys = Prec.high(
    keymap.of([
      {
        key: 'Mod-s',
        preventDefault: true,
        run: () => {
          onSaveCompile?.()
          return true
        },
      },
      {
        key: 'Mod-Enter',
        preventDefault: true,
        run: () => {
          onSaveCompile?.()
          return true
        },
      },
      {
        key: 'Mod-b',
        preventDefault: true,
        run: (view) => wrapSel(view, '\\textbf{', '}', 'bold text'),
      },
      {
        key: 'Mod-i',
        preventDefault: true,
        run: (view) => wrapSel(view, '\\textit{', '}', 'italic text'),
      },
      {
        key: 'Mod-/',
        preventDefault: true,
        run: (view) => toggleLineComments(view),
      },
      {
        key: 'Shift-Alt-f',
        preventDefault: true,
        run: (view) => formatCurrentDoc(view),
      },
    ]),
  )

  const makeExtensions = (opts) => [
    latex,
    history(),
    bracketMatching(),
    foldGutter(),
    highlightActiveLine(),
    highlightActiveLineGutter(),
    numComp.of(opts.numbers ? lineNumbers() : []),
    wrapComp.of(opts.wordWrap ? EditorView.lineWrapping : []),
    themeComp.of(opts.theme === 'dark' ? darkHighlight : lightHighlight),
    autoCloseComp.of(autoCloseExt(opts.autoCloseBrackets)),
    pasteHandler,
    EditorView.contentAttributes.of({
      'aria-label': 'LaTeX source editor',
      spellcheck: 'false',
    }),
    highPriorityKeys,
    keymap.of([
      ...historyKeymap,
      ...searchKeymap,
      ...foldKeymap,
      indentWithTab,
      ...defaultKeymap,
    ]),
    EditorView.updateListener.of((update) => {
      if (update.docChanged) onChange(update.state.doc.toString())
      if (update.docChanged || update.selectionSet) {
        const at = update.state.selection.main.head
        const line = update.state.doc.lineAt(at)
        onPosition(line.number, at - line.from + 1)
      }
    }),
  ]

  const view = new EditorView({ parent, extensions: makeExtensions(currentOpts) })
  const states = new Map()

  function applyConfig(opts) {
    currentOpts = { ...currentOpts, ...opts }
    view.dispatch({
      effects: [
        numComp.reconfigure(currentOpts.numbers ? lineNumbers() : []),
        wrapComp.reconfigure(
          currentOpts.wordWrap ? EditorView.lineWrapping : [],
        ),
        themeComp.reconfigure(
          currentOpts.theme === 'dark' ? darkHighlight : lightHighlight,
        ),
        autoCloseComp.reconfigure(autoCloseExt(currentOpts.autoCloseBrackets)),
      ],
    })
  }

  return {
    open(path, text, opts) {
      if (opts) currentOpts = { ...currentOpts, ...opts }
      if (current) states.set(current, view.state)
      const saved = states.get(path)
      if (saved && saved.doc.toString() === text) {
        view.setState(saved)
      } else {
        view.setState(
          EditorState.create({
            doc: text,
            extensions: makeExtensions(currentOpts),
          }),
        )
      }
      current = path
      applyConfig(currentOpts)
      const at = view.state.selection.main.head
      const line = view.state.doc.lineAt(at)
      onPosition(line.number, at - line.from + 1)
    },
    renamePath(oldPath, newPath) {
      if (states.has(oldPath)) {
        states.set(newPath, states.get(oldPath))
        states.delete(oldPath)
      }
      if (current === oldPath) current = newPath
    },
    removePath(path) {
      states.delete(path)
      if (current === path) current = null
    },
    reset() {
      states.clear()
      current = null
    },
    configure(opts) {
      applyConfig(opts)
    },
    find() {
      openSearchPanel(view)
    },
    undo() {
      undo(view)
      view.focus()
    },
    redo() {
      redo(view)
      view.focus()
    },
    jump(pos) {
      const clamped = Math.max(0, Math.min(pos, view.state.doc.length))
      view.dispatch({
        selection: { anchor: clamped },
        effects: EditorView.scrollIntoView(clamped, { y: 'center' }),
      })
      view.focus()
    },
    jumpLine(lineNum) {
      const clamped = Math.max(1, Math.min(lineNum, view.state.doc.lines))
      const line = view.state.doc.line(clamped)
      view.dispatch({
        selection: { anchor: line.from },
        effects: EditorView.scrollIntoView(line.from, { y: 'center' }),
      })
      view.focus()
    },
    wrapSelection(before, after, placeholder) {
      wrapSel(view, before, after, placeholder)
    },
    insertSnippet(snippet) {
      const sel = view.state.selection.main
      view.dispatch({
        changes: { from: sel.from, to: sel.to, insert: snippet },
        selection: { anchor: sel.from + snippet.length },
      })
      view.focus()
    },
    toggleComment() {
      toggleLineComments(view)
    },
    formatAndFix() {
      formatCurrentDoc(view)
    },
    focus() {
      view.focus()
    },
  }
}
