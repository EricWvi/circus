// Colors code without an editor: the language's parser gives a tree, and
// `highlightCode` turns it into pieces of text with the classes of
// `codeHighlighter`. Loaded on demand (use-code-lines.ts), with
// `@lezer/highlight`.

import type { Language } from "@codemirror/language"
import { TreeFragment, type Tree } from "@lezer/common"
import { highlightCode } from "@lezer/highlight"

import { codeHighlighter } from "./highlight"
import type { CodeLine, CodeLines, CodePiece } from "./use-code-lines"

/** Code colored in a language, with the tree a longer version of it can be parsed from. */
export interface Highlighted {
  code: string
  language: Language
  lines: CodeLines
  tree: Tree
}

/** How long a parse runs before the page gets its turn. */
const SLICE_MS = 8

const pause = () => new Promise<void>((resolve) => setTimeout(resolve, 0))

/** The lines of `code` from its tree, reusing those of `previous` that came out the same. */
function linesOf(code: string, tree: Tree, previous: CodeLines | undefined): CodeLines {
  const lines: CodePiece[][] = [[]]
  highlightCode(
    code,
    tree,
    codeHighlighter,
    (text, cls) => lines[lines.length - 1]!.push({ text, cls }),
    () => lines.push([]),
  )
  if (!previous) return lines
  return lines.map((line, i) => {
    const before = previous[i]
    return before && sameLine(before, line) ? before : line
  })
}

const sameLine = (a: CodeLine, b: CodeLine) =>
  a.length === b.length && a.every((piece, i) => piece.text === b[i]!.text && piece.cls === b[i]!.cls)

/** Where `a` and `b` first differ. */
function commonPrefix(a: string, b: string) {
  const n = Math.min(a.length, b.length)
  if (b.startsWith(a)) return a.length
  let i = 0
  while (i < n && a.charCodeAt(i) === b.charCodeAt(i)) i++
  return i
}

/** What a new parse may reuse of an earlier one, of code that differs from `code` after their common start. */
function fragmentsFrom(previous: Highlighted | null | undefined, code: string, language: Language) {
  if (!previous || previous.language !== language) return undefined
  const from = commonPrefix(previous.code, code)
  return TreeFragment.applyChanges(TreeFragment.addTree(previous.tree), [
    { fromA: from, toA: previous.code.length, fromB: from, toB: code.length },
  ])
}

/** Colors `code` at once: for short code, which takes a few milliseconds. */
export function highlightNow(code: string, language: Language): CodeLines {
  return linesOf(code, language.parser.parse(code), undefined)
}

/**
 * Colors `code`, parsing it a slice at a time so the page stays responsive
 * however long it is. With `previous` (the same block, shorter or changed),
 * reuses what it can of its parse, and its lines that come out the same.
 * Null once `signal` aborts.
 */
export async function highlight(
  code: string,
  language: Language,
  previous?: Highlighted | null,
  signal?: AbortSignal,
): Promise<Highlighted | null> {
  const parse = language.parser.startParse(code, fragmentsFrom(previous, code, language))
  let tree: Tree | null = null
  while (tree === null) {
    const until = performance.now() + SLICE_MS
    while (tree === null && performance.now() < until) tree = parse.advance()
    if (tree === null) {
      await pause()
      if (signal?.aborted) return null
    }
  }
  return { code, language, tree, lines: linesOf(code, tree, previous?.lines) }
}
