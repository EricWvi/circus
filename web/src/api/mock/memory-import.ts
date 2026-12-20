// The mock's native memory: what a device's daemon finds in Claude Code's
// own memory directory for a location, and what importing it into a
// project's (empty) memory would do. Words in the location's path pick
// the outcome (docs/mock/project-features.md); any other path finds the demo native memory.

import type { MemoryImportFailure, MemoryImportFailureCode, MemoryImportPreview, NativeMemorySkipReason } from "@/api/types"
import { MEMORY_INDEX } from "@/lib/memory"
import { fakeCommitId } from "@/mock/ledger"

/** What the daemon read: the files it accepts (with their content) and those it skips. */
export interface MockNativeScan {
  nativeDir: string
  files: { name: string; content: string }[]
  skipped: { name: string; reason: NativeMemorySkipReason }[]
}

/** A failure as the daemon or the control plane reports it. */
export function importFailure(
  code: MemoryImportFailureCode,
  { nativeDir = "", fileCount = 0, totalBytes = 0 }: { nativeDir?: string; fileCount?: number; totalBytes?: number } = {},
): MemoryImportFailure {
  return { code, message: `mock: ${code}`, nativeDir, fileCount, totalBytes }
}

/** The memory repository's limits, as an import applies them. */
const MAX_FILES = 200
const MAX_TOTAL_BYTES = 2 * 1024 * 1024

/** A home directory for a device of `os`, as the daemon user's. */
export function homeOf(os: string): string {
  if (os === "darwin") return "/Users/eric"
  if (os === "windows") return "C:\\Users\\eric"
  return "/home/eric"
}

/**
 * Claude Code's native memory directory for a repository root: under the
 * home directory, `.claude/projects/<key>/memory`, where the key is the
 * root with every character outside [A-Za-z0-9] replaced by "-".
 */
export function nativeMemoryDir(home: string, root: string): string {
  const key = [...root].map((ch) => (/^[A-Za-z0-9]$/.test(ch) ? ch : "-")).join("")
  const sep = home.includes("\\") ? "\\" : "/"
  return [home, ".claude", "projects", key, "memory"].join(sep)
}

const bytes = (s: string) => new TextEncoder().encode(s).length

/** A stand-in for a SHA-256 in lowercase hex: 64 digits, the same for the same text. */
export function fakeSha256(text: string): string {
  return fakeCommitId(`a:${text}`) + fakeCommitId(`b:${text}`).slice(0, 24)
}

const nativeIndex = `# Memory

- [User profile](user_profile.md) — Eric reviews every change; prefers short answers
- [Code style](feedback_style.md) — English names and comments, no abbreviations
- [Release scripts](project_release_scripts.md) — what each script in \`scripts/\` does
- [Links](reference_links.md) — where the build logs live
`

const nativeFiles = (revision: number): MockNativeScan["files"] => [
  { name: MEMORY_INDEX, content: nativeIndex },
  {
    name: "feedback_style.md",
    content: `---
name: Code style
description: English names and comments, no abbreviations
type: feedback
---

Write identifiers and comments in English and spell words out.
${revision > 0 ? "\nAlso: keep each script under 200 lines.\n" : ""}`,
  },
  {
    name: "project_release_scripts.md",
    content: `---
name: Release scripts
description: What each script in scripts/ does
type: project
---

- \`scripts/tag.sh\` tags a release and pushes the tag.
- \`scripts/notes.sh\` drafts the release notes from merged pull requests.
`,
  },
  {
    name: "reference_links.md",
    content: `---
name: Links
type: reference
---

Build logs: <https://ci.example.com/toolbox>
`,
  },
  {
    name: "user_profile.md",
    content: `---
name: User profile
description: Eric reviews every change; prefers short answers
type: user
---

Eric maintains toolbox and reviews every change before it lands.
`,
  },
]

/** One of each reason the daemon skips a file for, in byte order of the names. */
const nativeSkipped: MockNativeScan["skipped"] = [
  { name: "Draft notes.md", reason: "invalid_name" },
  { name: "Ideas.md", reason: "case_collision" },
  { name: "build-log.md", reason: "too_large" },
  { name: "export.md", reason: "not_utf8" },
  { name: "ideas.md", reason: "case_collision" },
  { name: "notes-\\xe9t\\xe9.md", reason: "invalid_name" },
  { name: "shared.md", reason: "not_regular" },
]

/**
 * Scans a location's native memory, `attempt` counting this location's
 * scans so far (from 0). The first word of the path that the table in
 * docs/mock/project-features.md names picks the outcome; `delayMs` is how long the device
 * takes to answer.
 */
export function scanNativeMemory(
  path: string,
  home: string,
  attempt: number,
): { delayMs: number; outcome: MockNativeScan | MemoryImportFailure } {
  const nativeDir = nativeMemoryDir(home, path)
  const fail = (code: MemoryImportFailureCode, extra: { fileCount?: number; totalBytes?: number; delayMs?: number } = {}) => ({
    delayMs: extra.delayMs ?? 0,
    outcome: importFailure(code, { nativeDir: code === "not_git_repository" ? "" : nativeDir, ...extra }),
  })
  const word = /not-git|no-memory|unreadable|busy|io-error|too-many|too-large|timeout|bad-request|nothing|no-index|changing|slow|single|mystery/.exec(
    path,
  )?.[0]
  switch (word) {
    case "not-git":
      return fail("not_git_repository")
    case "no-memory":
      return fail("native_directory_missing")
    case "unreadable":
      return fail("unreadable")
    case "busy":
      return fail("busy")
    case "io-error":
      return fail("io")
    case "bad-request":
      return fail("invalid_request")
    case "too-many":
      return fail("over_limit", { fileCount: 240, totalBytes: 96_000 })
    case "too-large":
      return fail("over_limit", { fileCount: 150, totalBytes: 2_400_000 })
    case "timeout":
      return fail("timeout", { delayMs: 3000 })
    case "nothing":
      return { delayMs: 0, outcome: { nativeDir, files: [], skipped: nativeSkipped } }
    case "no-index":
      return { delayMs: 0, outcome: { nativeDir, files: nativeFiles(0).filter((f) => f.name !== MEMORY_INDEX), skipped: [] } }
    case "changing":
      // The device's memory changes once, after the first scan.
      return { delayMs: 0, outcome: { nativeDir, files: nativeFiles(Math.min(attempt, 1)), skipped: nativeSkipped } }
    case "single":
      // One file to import and one skipped for a reason this Web doesn't know (a newer daemon's).
      return {
        delayMs: 0,
        outcome: {
          nativeDir,
          files: nativeFiles(0).filter((f) => f.name === "user_profile.md"),
          skipped: [{ name: "notes.lnk", reason: "unspecified" }],
        },
      }
    case "mystery":
      // A failure code this Web doesn't know (a newer daemon's).
      return fail("unspecified")
    case "slow":
      return { delayMs: 2000, outcome: { nativeDir, files: nativeFiles(0), skipped: nativeSkipped } }
    default:
      return { delayMs: 0, outcome: { nativeDir, files: nativeFiles(0), skipped: nativeSkipped } }
  }
}

/**
 * What importing a scan into memory whose head has `existing` files
 * would take: the accepted files, the skipped ones (a native name that
 * case-folds onto a kept index joins them), the fingerprint; an
 * `over_limit` failure when the result would pass the repository's limits.
 */
export function importPlanOf(
  scan: MockNativeScan,
  existing: ReadonlyMap<string, string>,
): Pick<MemoryImportPreview, "files" | "skipped" | "fingerprint"> & { contents: Map<string, string> } | MemoryImportFailure {
  const keptIndex = existing.has(MEMORY_INDEX) && !scan.files.some((f) => f.name === MEMORY_INDEX)
  const colliding = (name: string) => keptIndex && name !== MEMORY_INDEX && name.toLowerCase() === MEMORY_INDEX.toLowerCase()
  const files = scan.files.filter((f) => !colliding(f.name))
  const skipped = [...scan.skipped, ...scan.files.filter((f) => colliding(f.name)).map((f) => ({ name: f.name, reason: "case_collision" as const }))]
  skipped.sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0))
  const total = files.reduce((n, f) => n + bytes(f.content), keptIndex ? bytes(existing.get(MEMORY_INDEX)!) : 0)
  const count = files.length + (keptIndex ? 1 : 0)
  if (count > MAX_FILES || total > MAX_TOTAL_BYTES) {
    return importFailure("over_limit", { nativeDir: scan.nativeDir, fileCount: count, totalBytes: total })
  }
  const withHashes = files.map((f) => ({ name: f.name, sizeBytes: bytes(f.content), sha256: fakeSha256(f.content) }))
  return {
    files: withHashes,
    skipped,
    fingerprint: fakeSha256(withHashes.map((f) => `${f.name}\0${f.sha256}\n`).join("")),
    contents: new Map(files.map((f) => [f.name, f.content])),
  }
}
