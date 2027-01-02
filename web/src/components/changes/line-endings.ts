// A file's line endings, which CodeMirror makes all alike as it reads a
// text: two sides that differ only in them are the same text to the merge
// view, so the diff's tab says so itself.

/** How a text ends its lines: `\r\n`, `\n`, both, or it has no line break. */
export type LineEndings = "CRLF" | "LF" | "mixed" | null

export function lineEndingsOf(text: string): LineEndings {
  let crlf = false
  let lf = false
  for (let at = text.indexOf("\n"); at >= 0; at = text.indexOf("\n", at + 1)) {
    if (at > 0 && text.charCodeAt(at - 1) === 13) crlf = true
    else lf = true
    if (crlf && lf) return "mixed"
  }
  return crlf ? "CRLF" : lf ? "LF" : null
}

/**
 * How the line endings changed between two texts, or null when they didn't
 * (or a side has no line break to tell by); `only`: nothing else differs.
 * Texts the same once their line endings are alike, and not as stored,
 * changed only those, though both may be mixed (some lines moved from one
 * style to the other): `from` and `to` are then the same.
 */
export function lineEndingChange(before: string, after: string): { from: Exclude<LineEndings, null>; to: Exclude<LineEndings, null>; only: boolean } | null {
  const from = lineEndingsOf(before)
  const to = lineEndingsOf(after)
  if (from === null || to === null) return null
  const plain = (text: string) => text.replace(/\r\n/g, "\n")
  if (before !== after && plain(before) === plain(after)) return { from, to, only: true }
  return from === to ? null : { from, to, only: false }
}
