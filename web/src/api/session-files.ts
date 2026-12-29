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
  /** NOT_FOUND: no such path in the working directory. */
  pathNotFound: "FILES_PATH_NOT_FOUND",
  /** INVALID_ARGUMENT: an agent's session has no files of its own to show. */
  mainSessionOnly: "FILES_MAIN_SESSION_ONLY",
  /** INVALID_ARGUMENT: a listing of something that isn't a directory. */
  notDirectory: "FILES_NOT_DIRECTORY",
  /** INVALID_ARGUMENT: the path resolves outside the working directory. */
  outsideRoot: "FILES_OUTSIDE_ROOT",
  /** INVALID_ARGUMENT: a malformed path, or one over 4096 bytes. */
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
} as const

/** The most bytes a relative path has. */
export const MAX_PATH_BYTES = 4096

/** The most entries a listing has; past it (or past the device's scan of 20,000) it is cut. */
export const MAX_LISTED_ENTRIES = 5000

/**
 * The header of a session file's preview with the file's whole size, in
 * bytes: on a preview, and on a 413 or 415 for a regular file; not on the
 * 415 for a file that isn't one.
 */
export const FILE_SIZE_HEADER = "X-Circus-File-Size"

/** The last component of a relative path (the path itself at the top). */
export const fileName = (path: string) => path.slice(path.lastIndexOf("/") + 1)

/** The directory of a relative path: `""` at the top. */
export const fileDirectory = (path: string) => {
  const at = path.lastIndexOf("/")
  return at < 0 ? "" : path.slice(0, at)
}

/** A child's path in a directory. */
export const childPath = (directory: string, name: string) => (directory === "" ? name : `${directory}/${name}`)

/** The last component of an absolute path on a device, `/` or `C:\` style (the path itself when it has none). */
export function rootName(root: string): string {
  const trimmed = root.replace(/[/\\]+$/, "")
  const name = trimmed.slice(Math.max(trimmed.lastIndexOf("/"), trimmed.lastIndexOf("\\")) + 1)
  return name || root
}
