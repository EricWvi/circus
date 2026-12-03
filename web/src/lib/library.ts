// The Library's limits, checked in the browser before anything is sent
// (the server checks the same: see library.proto), and its sizes as
// people read them.

import { currentLanguage } from "@/i18n/i18n"

/** The largest file, 2 GiB. */
export const MAX_FILE_BYTES = 2 ** 31
/** The most files a folder holds. */
export const MAX_FOLDER_FILES = 10_000
export const MAX_NAME_BYTES = 255
export const MAX_PATH_BYTES = 1024

const encoder = new TextEncoder()
const utf8Length = (text: string) => encoder.encode(text).length
// C0, DEL and C1 controls.
// oxlint-disable-next-line no-control-regex
const CONTROL = /[\u0000-\u001f\u007f-\u009f]/
// A lone surrogate has no UTF-8 encoding.
const LONE_SURROGATE = /[\ud800-\udbff](?![\udc00-\udfff])|(?<![\ud800-\udbff])[\udc00-\udfff]/

/** Why a name is refused. */
export type NameProblem = "empty" | "too_long" | "slash" | "control" | "encoding"

/** Why a name (of an item, or one segment of a path) is refused; null when it is fine. */
export function nameProblem(name: string): NameProblem | null {
  if (name === "") return "empty"
  if (LONE_SURROGATE.test(name)) return "encoding"
  if (CONTROL.test(name)) return "control"
  if (name.includes("/")) return "slash"
  if (utf8Length(name) > MAX_NAME_BYTES) return "too_long"
  return null
}

/** Why a path inside a folder is refused. */
export type PathProblem = NameProblem | "dot_segment" | "path_too_long"

/** Why a relative, "/"-separated path is refused; null when it is fine. */
export function pathProblem(path: string): PathProblem | null {
  if (utf8Length(path) > MAX_PATH_BYTES) return "path_too_long"
  for (const segment of path.split("/")) {
    if (segment === "." || segment === "..") return "dot_segment"
    const problem = nameProblem(segment)
    if (problem) return problem
  }
  return null
}

/** One thing wrong with an upload, found before it is sent. */
export type UploadProblem =
  | { kind: "name"; problem: NameProblem }
  | { kind: "no_files" }
  | { kind: "too_many_files"; count: number }
  /** A dropped folder whose reading stopped past the limit. */
  | { kind: "over_file_limit"; max: number }
  | { kind: "file_too_large"; path: string; sizeBytes: number }
  | { kind: "path"; path: string; problem: PathProblem }
  | { kind: "duplicate"; path: string }
  | { kind: "file_and_directory"; path: string }

/** What is wrong with a single file to upload as an item; empty when nothing is. */
export function fileProblems(name: string, sizeBytes: number): UploadProblem[] {
  const problems: UploadProblem[] = []
  const nameIssue = nameProblem(name)
  if (nameIssue) problems.push({ kind: "name", problem: nameIssue })
  if (sizeBytes > MAX_FILE_BYTES) problems.push({ kind: "file_too_large", path: name, sizeBytes })
  return problems
}

/**
 * What is wrong with a folder to upload: its name, its file count, each
 * file's path and size, paths given twice, and a path that names a file
 * and a directory at once. Empty when nothing is.
 */
export function folderProblems(name: string, files: readonly { path: string; sizeBytes: number }[]): UploadProblem[] {
  const problems: UploadProblem[] = []
  const nameIssue = nameProblem(name)
  if (nameIssue) problems.push({ kind: "name", problem: nameIssue })
  if (files.length === 0) problems.push({ kind: "no_files" })
  if (files.length > MAX_FOLDER_FILES) problems.push({ kind: "too_many_files", count: files.length })
  const paths = new Set<string>()
  for (const f of files) {
    const problem = pathProblem(f.path)
    if (problem) problems.push({ kind: "path", path: f.path, problem })
    if (f.sizeBytes > MAX_FILE_BYTES) problems.push({ kind: "file_too_large", path: f.path, sizeBytes: f.sizeBytes })
    if (paths.has(f.path)) problems.push({ kind: "duplicate", path: f.path })
    paths.add(f.path)
  }
  for (const path of paths) {
    let slash = path.indexOf("/")
    while (slash > 0) {
      const directory = path.slice(0, slash)
      if (paths.has(directory)) problems.push({ kind: "file_and_directory", path: directory })
      slash = path.indexOf("/", slash + 1)
    }
  }
  return problems
}

const GIB = 1024 ** 3

/**
 * A size in GB (1024-based) for the usage summary: one decimal under 10,
 * none from there on ("3.2", "20").
 */
export function formatGB(bytes: number, language: string = currentLanguage()): string {
  const value = Math.max(0, bytes) / GIB
  const digits = Number(value.toFixed(1)) < 10 ? 1 : 0
  return new Intl.NumberFormat(language, { minimumFractionDigits: digits, maximumFractionDigits: digits }).format(value)
}

const UNITS = ["B", "KB", "MB", "GB", "TB"] as const

/**
 * A size for people, 1024-based with the units the same in every
 * language: whole bytes, else one decimal under 10 and none from there on
 * ("812 B", "3.4 MB", "120 GB").
 */
export function formatSize(bytes: number, language: string = currentLanguage()): string {
  let value = Math.max(0, bytes)
  let unit = 0
  while (value >= 1024 && unit < UNITS.length - 1) {
    value /= 1024
    unit++
  }
  // "1024.0 KB" reads as the next unit.
  if (unit < UNITS.length - 1 && unit > 0 && Number(value.toFixed(value < 10 ? 1 : 0)) >= 1024) {
    value /= 1024
    unit++
  }
  const digits = unit === 0 || Number(value.toFixed(1)) >= 10 ? 0 : 1
  const number = new Intl.NumberFormat(language, {
    minimumFractionDigits: digits,
    maximumFractionDigits: digits,
    useGrouping: false,
  })
  return `${number.format(value)} ${UNITS[unit]}`
}

/** How full the quota is: below 80 %, at or over 80 %, at or over 100 %. */
export type UsageLevel = "normal" | "warning" | "full"

/** The quota's level for `usedBytes`. */
export function usageLevel(usedBytes: number, quotaBytes: number): UsageLevel {
  if (quotaBytes <= 0) return usedBytes > 0 ? "full" : "normal"
  if (usedBytes >= quotaBytes) return "full"
  if (usedBytes * 5 >= quotaBytes * 4) return "warning"
  return "normal"
}

/** Everything the quota counts. */
export const usedBytes = (u: { fileBytes: number; sessionBytes: number; uploadBytes: number }) =>
  u.fileBytes + u.sessionBytes + u.uploadBytes

/** The Library's routes. */
export const LIBRARY_PATH = "/library"
export const LIBRARY_SESSIONS_PATH = "/library/sessions"
/** A folder's view, at `directory` (its top when empty). */
export function folderPath(itemId: string, directory = ""): string {
  const base = `/library/items/${encodeURIComponent(itemId)}`
  return directory === "" ? base : `${base}?dir=${encodeURIComponent(directory)}`
}
