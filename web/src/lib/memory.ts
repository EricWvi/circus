// How the memory page reads a project's memory files: their names, their
// front matter, and the part of the index sessions load.

/** The index file Claude Code loads into every session. */
export const MEMORY_INDEX = "MEMORY.md"

/** How many lines of the index Claude Code loads; the rest isn't loaded. */
export const MEMORY_INDEX_LINES = 200

/**
 * Whether a name is a memory file's: one path component of letters,
 * digits, ".", "_" or "-" ending in ".md", at most 255 bytes, as the
 * server's rules have it.
 */
export function validMemoryName(name: string): boolean {
  return name.length <= 255 && name.length > 3 && /^[A-Za-z0-9._-]+\.md$/.test(name)
}

/** A commit id as the server gives one: 40 or 64 lowercase hex digits. */
export const validCommitId = (commit: string) => /^(?:[0-9a-f]{40}|[0-9a-f]{64})$/.test(commit)

/**
 * A file's YAML front matter (between the opening "---" line and the next
 * line that is exactly "---"), as text, and the Markdown after it. Without
 * front matter, the whole file is the body; empty front matter is "".
 */
export function splitFrontMatter(content: string): { frontMatter: string | null; body: string } {
  const match = /^---\r?\n(?:([\s\S]*?)\r?\n)?---\r?(?:\n|$)/.exec(content)
  if (!match) return { frontMatter: null, body: content }
  return { frontMatter: match[1] ?? "", body: content.slice(match[0].length) }
}

/** How many UTF-16 code units (JavaScript string length) of the index Claude Code loads. */
export const MEMORY_INDEX_CHARS = 25_000

/** Which of the index's limits ends what sessions load. */
export type IndexLimit = "lines" | "chars"

/**
 * The index split where sessions stop loading it, exactly as Claude Code
 * loads it: the content trimmed, at most its first `MEMORY_INDEX_LINES`
 * lines, then, when that is longer than `MEMORY_INDEX_CHARS` code units,
 * cut at the last line break within them (the last kept line's break
 * doesn't count). A first line longer than the limit is cut inside it, its
 * first `MEMORY_INDEX_CHARS` units loaded (`partialLine`). `limit` says
 * which limit ended what is loaded; `rest` and `limit` are null when all of
 * it loads. `loaded` and `rest` are the content as written, leading and
 * trailing blanks included.
 */
export function splitIndex(content: string): {
  loaded: string
  rest: string | null
  limit: IndexLimit | null
  partialLine: boolean
} {
  const trimmed = content.trim()
  const lines = trimmed.split("\n")
  const overLines = lines.length > MEMORY_INDEX_LINES
  if (!overLines && trimmed.length <= MEMORY_INDEX_CHARS) return { loaded: content, rest: null, limit: null, partialLine: false }
  let kept = overLines ? lines.slice(0, MEMORY_INDEX_LINES).join("\n") : trimmed
  let limit: IndexLimit = "lines"
  let partialLine = false
  if (kept.length > MEMORY_INDEX_CHARS) {
    const at = kept.lastIndexOf("\n", MEMORY_INDEX_CHARS)
    partialLine = at <= 0
    kept = kept.slice(0, partialLine ? MEMORY_INDEX_CHARS : at)
    limit = "chars"
  }
  // Where the trimmed content starts in the content as written.
  const cut = content.length - content.trimStart().length + kept.length
  return { loaded: content.slice(0, cut), rest: content.slice(cut), limit, partialLine }
}

/**
 * A blank or heading line after the white space the server's
 * `bytes.TrimSpace` trims (Go's `unicode.IsSpace`).
 */
const blankOrHeading = /^[\t\n\v\f\r \u0085\u00a0\u1680\u2000-\u200a\u2028\u2029\u202f\u205f\u3000]*(?:#|$)/

/**
 * Whether an index has nothing but blank lines and ATX heading lines (a
 * line whose first character after white space is "#"; a Setext underline
 * is text), as the server decides memory is empty for an import: lines
 * split at CR or LF, Unicode white space trimmed.
 */
export function indexIsEmpty(content: string): boolean {
  return content.split(/\r\n|\r|\n/).every((line) => blankOrHeading.test(line))
}

/**
 * Whether memory is empty enough to import into: no file but the index,
 * and the index (when there is one) only headings and blank lines.
 * `index` is the index's content; null while it isn't known yet.
 * Returns null when that isn't known yet, and why not otherwise.
 */
export function memoryEmptiness(
  files: readonly { path: string }[],
  index: string | null,
): "empty" | "files" | "index" | null {
  if (files.some((f) => f.path !== MEMORY_INDEX)) return "files"
  if (!files.some((f) => f.path === MEMORY_INDEX)) return "empty"
  if (index === null) return null
  return indexIsEmpty(index) ? "empty" : "index"
}
