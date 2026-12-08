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

/** How many bytes (UTF-8) of the index Claude Code loads; the rest isn't loaded. */
export const MEMORY_INDEX_BYTES = 25 * 1024

/** Which of the index's limits ends what sessions load. */
export type IndexLimit = "lines" | "bytes"

/** The length (in UTF-16 units) of the longest prefix of at most `max` UTF-8 bytes; null when all of it fits. */
function bytePrefix(content: string, max: number): number | null {
  let bytes = 0
  let i = 0
  for (const ch of content) {
    const cp = ch.codePointAt(0)!
    bytes += cp < 0x80 ? 1 : cp < 0x800 ? 2 : cp < 0x10000 ? 3 : 4
    if (bytes > max) return i
    i += ch.length
  }
  return null
}

/**
 * The index split where sessions stop loading it: after
 * `MEMORY_INDEX_LINES` lines or `MEMORY_INDEX_BYTES` bytes, whichever comes
 * first, and which limit that was. `rest` is null when nothing but blank
 * lines comes after.
 */
export function splitIndex(content: string): { loaded: string; rest: string | null; limit: IndexLimit | null } {
  let lineEnd: number | null = -1
  for (let line = 0; line < MEMORY_INDEX_LINES && lineEnd !== null; line++) {
    const at = content.indexOf("\n", lineEnd + 1)
    lineEnd = at < 0 ? null : at
  }
  const byLines = lineEnd === null ? null : lineEnd + 1
  const byBytes = bytePrefix(content, MEMORY_INDEX_BYTES)
  const [cut, limit]: [number | null, IndexLimit] =
    byLines !== null && (byBytes === null || byLines <= byBytes) ? [byLines, "lines"] : [byBytes, "bytes"]
  if (cut === null) return { loaded: content, rest: null, limit: null }
  const rest = content.slice(cut)
  if (rest.trim() === "") return { loaded: content, rest: null, limit: null }
  return { loaded: content.slice(0, cut), rest, limit }
}
