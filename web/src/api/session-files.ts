// A main session's working directory on its device, read only: listing a
// directory (SessionFileService.ListSessionFiles over Connect) and a file's
// preview (plain HTTP, as the Library's; see `library-http.ts`). The client
// interface is `SessionFilesService` in `types.ts`.

/**
 * ErrorInfo reasons of SessionFileService's refusals, and of the preview
 * endpoint's `Circus-Error-Reason`. A session that isn't the caller's or is
 * gone is NOT_FOUND with the reason `NOT_FOUND`; a failure of the server's
 * own is INTERNAL (`INTERNAL`), said in the general words.
 */
export const SESSION_FILE_REASONS = {
  /** NOT_FOUND: no such path (a dangling or looping link too). */
  pathNotFound: "FILES_PATH_NOT_FOUND",
  /** INVALID_ARGUMENT: an agent's session has no files of its own to show. */
  mainSessionOnly: "FILES_MAIN_SESSION_ONLY",
  /** INVALID_ARGUMENT: a listing of something that isn't a directory (of a link: it is a file). */
  notDirectory: "FILES_NOT_DIRECTORY",
  /** INVALID_ARGUMENT: a malformed path (not lexically clean), or one over 4096 bytes. */
  invalidPath: "FILES_INVALID_PATH",
  /** INVALID_ARGUMENT: not a regular file (a socket, a device, a FIFO). The preview answers it as 415. */
  notRegular: "FILES_NOT_REGULAR",
  /** RESOURCE_EXHAUSTED (HTTP 429): the user's device reads are all taken; try again shortly. */
  busy: "FILES_BUSY",
  /** FAILED_PRECONDITION. */
  sessionArchived: "FILES_SESSION_ARCHIVED",
  /** FAILED_PRECONDITION: the session's folder isn't ready yet. */
  folderNotReady: "FILES_FOLDER_NOT_READY",
  /** PERMISSION_DENIED: the device's user may not read it. */
  permissionDenied: "FILES_PERMISSION_DENIED",
  /** UNAVAILABLE. */
  deviceOffline: "FILES_DEVICE_OFFLINE",
  /** UNAVAILABLE: the device didn't answer in time. */
  timeout: "FILES_TIMEOUT",
  /** FAILED_PRECONDITION: the device has no ripgrep, so it can't search. */
  searchUnavailable: "FILES_SEARCH_UNAVAILABLE",
  /**
   * INVALID_ARGUMENT: a search's query or pattern isn't one the device takes
   * (too long, a line break or NUL); for a contents search, a pattern
   * ripgrep can't compile, its message ripgrep's own words, meant for the user.
   */
  invalidQuery: "FILES_INVALID_QUERY",
  /** ABORTED: a newer search of the same session replaced this one. */
  searchSuperseded: "FILES_SEARCH_SUPERSEDED",
  /** RESOURCE_EXHAUSTED (HTTP 413 for a download): larger than an attachment may be (2 GiB). */
  tooLarge: "FILES_TOO_LARGE",
  /** ABORTED: the file changed while it was read (a save). */
  changed: "FILES_CHANGED",
} as const

/** The longest query a search by name takes, in UTF-8 bytes. */
export const MAX_SEARCH_QUERY_BYTES = 256
/** The longest pattern a contents search takes, in UTF-8 bytes. */
export const MAX_SEARCH_PATTERN_BYTES = 1024
/** The most files a search by name answers. */
export const MAX_SEARCH_FILES = 200
/** The most files, and lines in all, a contents search answers. */
export const MAX_SEARCH_CONTENT_FILES = 200
export const MAX_SEARCH_CONTENT_LINES = 2000
/** The longest part of a line a contents search answers, in UTF-8 bytes. */
export const MAX_SEARCH_LINE_BYTES = 512

/** The most bytes a path has. */
export const MAX_PATH_BYTES = 4096

/** The most entries a listing has; past it (or past the device's scan of 20,000) it is cut. */
export const MAX_LISTED_ENTRIES = 5000

/**
 * The most bytes of link targets one listing carries, all its entries
 * together; the entries past it have no `linkTarget` (as a link whose text
 * isn't valid UTF-8).
 */
export const MAX_LISTED_LINK_TARGET_BYTES = 2 * 1024 * 1024

/**
 * The header of a session file's preview with the file's whole size, in
 * bytes: on a preview, and on a 413 or 415 for a regular file; not on the
 * 415 for a file that isn't one.
 */
export const FILE_SIZE_HEADER = "X-Circus-File-Size"

/** The last component of a path, relative or absolute (the path itself at the top). */
export const fileName = (path: string) => path.slice(path.lastIndexOf("/") + 1)

/** The directory of a relative path (`""` at the top), or of an absolute one (`/` at the top). */
export const fileDirectory = (path: string) => {
  const at = path.lastIndexOf("/")
  if (at < 0) return ""
  return at === 0 ? "/" : path.slice(0, at)
}

/**
 * An absolute `/`-separated path, lexically clean: one slash between
 * components, no `.`, and each `..` taking the component before it away
 * (none above the top), as Go's `path.Clean` does.
 */
export function cleanAbsolutePath(path: string): string {
  const parts: string[] = []
  for (const part of path.split("/")) {
    if (part === "" || part === ".") continue
    if (part === "..") parts.pop()
    else parts.push(part)
  }
  return `/${parts.join("/")}`
}

/**
 * The path a file's tab knows a file by, from a path as a tool names it
 * (absolute, or relative to the working directory `cwd`): a file lexically
 * inside the working directory by its relative path, as the tree has it
 * (so the tree and a tool card open the same tab), any other by its clean
 * absolute path. Null for a path that names no file of its own (empty, the
 * top, the working directory itself) or that isn't `/`-separated: a
 * Windows path (`C:\x\y.ts`, `\\host\share`, or relative with a
 * backslash), or a relative path without a working directory to join it to.
 */
export function fileTabPath(cwd: string, path: string): string | null {
  if (path === "" || path.includes("\0")) return null
  if (/^[A-Za-z]:/.test(path) || path.startsWith("\\") || (!path.startsWith("/") && path.includes("\\"))) return null
  const root = cwd.startsWith("/") ? cleanAbsolutePath(cwd) : null
  let absolute: string
  if (path.startsWith("/")) absolute = cleanAbsolutePath(path)
  else if (root !== null) absolute = cleanAbsolutePath(`${root}/${path}`)
  else return null
  if (absolute === "/" || absolute === root) return null
  if (root !== null) {
    const prefix = root === "/" ? "/" : `${root}/`
    if (absolute.startsWith(prefix)) return absolute.slice(prefix.length)
  }
  return absolute
}

/** A child's path in a directory. */
export const childPath = (directory: string, name: string) => (directory === "" ? name : `${directory}/${name}`)

/** The last component of an absolute path on a device, `/` or `C:\` style (the path itself when it has none). */
export function rootName(root: string): string {
  const trimmed = root.replace(/[/\\]+$/, "")
  const name = trimmed.slice(Math.max(trimmed.lastIndexOf("/"), trimmed.lastIndexOf("\\")) + 1)
  return name || root
}
