// The mock's project memory: each project's main line as a list of
// commits, kept in this tab's memory only. A file's content at any commit
// is found by replaying the commits up to it, which is all a read-only
// memory needs.

import { ApiError } from "@/api/errors"
import type { MemoryCommit, MemoryFile, MemoryFiles, OpenMemoryChangeset } from "@/api/types"
import { MEMORY_INDEX, memoryEmptiness, splitFrontMatter, validCommitId, validMemoryName } from "@/lib/memory"

/** One file a commit adds or changes (its whole content), or removes. */
export type MockMemoryChange = { path: string; content: string } | { path: string; deleted: true }

/** One main-line commit. */
export interface MockMemoryCommit {
  /** Full hex id. */
  commit: string
  atUnixMs: number
  /** The session whose changes it merged; empty for changes not from a session. */
  sessionId: string
  /**
   * The Git author's name; when missing, the session's name (as it is
   * now), as a session's merge has it.
   */
  author?: string
  /** First line of the message; "Merge memory changes" when missing. */
  summary?: string
  changes: MockMemoryChange[]
}

/** Every project's memory main line, oldest commit first, by project id. */
export type MockMemories = Map<string, MockMemoryCommit[]>

/** A memory changeset waiting to be merged. */
export interface MockOpenMemoryChangeset {
  changesetId: string
  /** Empty for one a worker opened. */
  sessionId: string
  changeCount: number
  openedAtUnixMs: number
  /** 0 before a collection, and for one a worker opened. */
  collectedAtUnixMs: number
  problemCount: number
  /** The main-line commit it started from; it fast-forwards while that is the head. */
  baseCommit: string
}

/** Every project's open memory changesets, by project id. */
export type MockOpenMemoryChangesets = Map<string, MockOpenMemoryChangeset[]>

/** Memory bounds, as the server applies them. */
export const MAX_MEMORY_PAGE_SIZE = 100
const DEFAULT_PAGE_SIZE = 50

/** Byte order, as Go compares strings (names are ASCII, so code units do). */
const compareBytes = (a: string, b: string) => (a < b ? -1 : a > b ? 1 : 0)

/**
 * The name, description and type of a file's YAML front matter, as the
 * server reads them for display: each only when it is a plain string;
 * front matter it can't read leaves all three unset.
 */
export function frontMatterOf(content: string): Pick<MemoryFile, "name" | "description" | "type"> {
  const { frontMatter } = splitFrontMatter(content)
  if (frontMatter === null) return {}
  const out: Record<string, string> = {}
  let parent = ""
  for (const line of frontMatter.split(/\r?\n/)) {
    if (line.trim() === "") continue
    // Claude Code writes the type under metadata, which wins over a
    // top-level type.
    const nested = /^\s+type:\s+(.*)$/.exec(line)
    if (nested && parent === "metadata") {
      const value = nested[1]!.trim()
      if (value !== "" && !/^[[{|>"']/.test(value)) out["metadata.type"] = value
    }
    if (/^\s/.test(line)) continue
    parent = /^metadata:\s*$/.test(line) ? "metadata" : ""
    const field = /^([A-Za-z_][\w-]*):(?:\s+(.*))?$/.exec(line)
    if (!field) return {}
    const [, key, raw = ""] = field
    let value = raw.trim()
    // A list, a mapping or a block scalar is not a string.
    if (value === "" || /^[[{|>]/.test(value)) continue
    const quoted = /^(["'])(.*)\1$/.exec(value)
    if (quoted) value = quoted[2]!
    else if (/^["']/.test(value)) return {}
    out[key!] = value
  }
  const type = out["metadata.type"] ?? out.type
  return {
    ...(out.name !== undefined ? { name: out.name } : {}),
    ...(out.description !== undefined ? { description: out.description } : {}),
    ...(type !== undefined ? { type } : {}),
  }
}

interface Replayed {
  content: string
  updatedAtUnixMs: number
  sessionId: string
}

/** The files after the commits up to and including `last` (all when -1). */
function replay(commits: readonly MockMemoryCommit[], last = commits.length - 1): Map<string, Replayed> {
  const files = new Map<string, Replayed>()
  for (const c of commits.slice(0, last + 1)) {
    for (const change of c.changes) {
      if ("deleted" in change) files.delete(change.path)
      else files.set(change.path, { content: change.content, updatedAtUnixMs: c.atUnixMs, sessionId: c.sessionId })
    }
  }
  return files
}

const bytes = (s: string) => new TextEncoder().encode(s).length

/** The files at the head, by path. */
export function headFilesOf(commits: readonly MockMemoryCommit[]): Map<string, string> {
  return new Map([...replay(commits)].map(([path, f]) => [path, f.content]))
}

/** Whether the memory at the head is empty, as the server decides it for an import. */
export function memoryEmptyOf(commits: readonly MockMemoryCommit[]): boolean {
  const files = headFilesOf(commits)
  return memoryEmptiness([...files.keys()].map((path) => ({ path })), files.get(MEMORY_INDEX) ?? null) === "empty"
}

/** A session's name, by its id; "" for a session that is gone (or none). */
export type SessionNames = (sessionId: string) => string

const noNames: SessionNames = () => ""

/** The memory at the head of the main line: `MEMORY.md` first, then the rest by path. */
export function memoryFilesOf(commits: readonly MockMemoryCommit[], nameOf: SessionNames = noNames): MemoryFiles {
  const files: MemoryFile[] = [...replay(commits)]
    .map(([path, f]) => ({
      path,
      sizeBytes: bytes(f.content),
      ...frontMatterOf(f.content),
      updatedAtUnixMs: f.updatedAtUnixMs,
      sessionId: f.sessionId,
      sessionName: f.sessionId === "" ? "" : nameOf(f.sessionId),
    }))
    .sort((a, b) =>
      a.path === MEMORY_INDEX ? -1 : b.path === MEMORY_INDEX ? 1 : compareBytes(a.path, b.path),
    )
  return { headCommit: commits.at(-1)?.commit ?? "", files }
}

const notFound = () => new ApiError("not_found", "Memory file not found.")
const invalid = (field: string) => new ApiError("invalid_argument", `Invalid ${field}.`, field)

/** One file at the head, or at `commit`. */
export function memoryFileOf(
  commits: readonly MockMemoryCommit[],
  path: string,
  commit = "",
): { commit: string; content: string } {
  if (!validMemoryName(path)) throw invalid("path")
  if (commit !== "" && !validCommitId(commit)) throw invalid("commit")
  const at = commit === "" ? commits.length - 1 : commits.findIndex((c) => c.commit === commit)
  if (at < 0) throw notFound()
  const file = replay(commits, at).get(path)
  if (!file) throw notFound()
  return { commit: commits[at]!.commit, content: file.content }
}

/**
 * The main line's commits, newest first, a page at a time. A page token
 * names the head it started from and how far it got, so a commit merged
 * between pages doesn't shift them.
 */
export function memoryHistoryOf(
  commits: readonly MockMemoryCommit[],
  pageSize = 0,
  pageToken = "",
  nameOf: SessionNames = noNames,
): { commits: MemoryCommit[]; nextPageToken: string } {
  if (!Number.isInteger(pageSize) || pageSize < 0 || pageSize > MAX_MEMORY_PAGE_SIZE) throw invalid("page_size")
  const size = pageSize === 0 ? DEFAULT_PAGE_SIZE : pageSize
  let head = commits.length
  let offset = 0
  if (pageToken !== "") {
    const token = /^h([0-9a-f]{40})o([0-9]+)$/.exec(pageToken)
    const at = token ? commits.findIndex((c) => c.commit === token[1]) : -1
    if (!token || at < 0) throw invalid("page_token")
    head = at + 1
    offset = Number(token[2])
  }
  const line = commits.slice(0, head).reverse()
  const page = line.slice(offset, offset + size).map((c) => {
    const index = commits.indexOf(c)
    const before = replay(commits, index - 1)
    const after = replay(commits, index)
    const paths = new Set(c.changes.map((ch) => ch.path))
    // Only paths that differ from the first parent count as changed.
    const changed = [...paths].filter((p) => before.get(p)?.content !== after.get(p)?.content)
    const sessionName = c.sessionId === "" ? "" : nameOf(c.sessionId)
    return {
      commit: c.commit,
      committedAtUnixMs: c.atUnixMs,
      sessionId: c.sessionId,
      sessionName,
      changedPaths: changed.sort(compareBytes),
      author: c.author ?? sessionName,
      summary: c.summary ?? "Merge memory changes",
    }
  })
  const next = offset + size < line.length ? `h${line[0]!.commit}o${offset + size}` : ""
  return { commits: page, nextPageToken: next }
}

/**
 * The open changesets, newest opened first (ties by id), each saying
 * whether it fast-forwards onto the head as it is now.
 */
export function openChangesetsOf(
  changesets: readonly MockOpenMemoryChangeset[],
  commits: readonly MockMemoryCommit[],
  nameOf: SessionNames = noNames,
): OpenMemoryChangeset[] {
  const head = commits.at(-1)?.commit ?? ""
  return [...changesets]
    .sort((a, b) => b.openedAtUnixMs - a.openedAtUnixMs || compareBytes(a.changesetId, b.changesetId))
    .map(({ baseCommit, ...c }) => ({
      ...c,
      sessionName: c.sessionId === "" ? "" : nameOf(c.sessionId),
      fastForward: baseCommit === head,
    }))
}
