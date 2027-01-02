// The Git repository that holds a main session's working directory, read
// only: its status and one file's diff (SessionGitService of
// proto/circus/v1/session_git.proto over Connect). The client interface is
// `SessionGitService` in `types.ts`; the types of what it answers are there
// too. Paths are relative to the repository's root.

import type { SessionGitChange, SessionGitStatus } from "./types"

/**
 * ErrorInfo reasons of SessionGitService's refusals. A session that isn't
 * the caller's or is gone is NOT_FOUND with the reason `NOT_FOUND`; a
 * failure of the server's own is INTERNAL, said in the general words.
 */
export const SESSION_GIT_REASONS = {
  /** INVALID_ARGUMENT: an agent's session has no repository of its own to show. */
  mainSessionOnly: "GIT_MAIN_SESSION_ONLY",
  /** INVALID_ARGUMENT: a malformed path (or side). */
  invalidPath: "GIT_INVALID_PATH",
  /** FAILED_PRECONDITION. */
  sessionArchived: "GIT_SESSION_ARCHIVED",
  /** FAILED_PRECONDITION: the session's folder isn't ready yet. */
  folderNotReady: "GIT_FOLDER_NOT_READY",
  /** FAILED_PRECONDITION: the device has no git. */
  unavailable: "GIT_UNAVAILABLE",
  /** FAILED_PRECONDITION: Git refuses the repository, which belongs to another user on the device (either read). */
  unsafeRepository: "GIT_UNSAFE_REPOSITORY",
  /** FAILED_PRECONDITION: a diff outside a repository (the status says so in its answer instead). */
  notRepository: "GIT_NOT_REPOSITORY",
  /** RESOURCE_EXHAUSTED: the user's device reads are all taken; try again shortly. */
  busy: "GIT_BUSY",
  /** UNAVAILABLE. */
  deviceOffline: "GIT_DEVICE_OFFLINE",
  /** UNAVAILABLE: the device didn't answer in time. */
  timeout: "GIT_TIMEOUT",
  /** NOT_FOUND: the file has no change on that side now. */
  pathNotChanged: "GIT_PATH_NOT_CHANGED",
} as const

/** The most files a status lists, the three groups together; past it, `truncated`. */
export const MAX_GIT_CHANGES = 5000

/** Which two sides of a file a diff compares: the head against the index, or the index against the working tree. */
export type SessionGitSide = "staged" | "unstaged"

/** The groups of a status, in the order they are listed. */
export const GIT_GROUPS = ["conflicts", "staged", "unstaged"] as const
export type SessionGitGroup = (typeof GIT_GROUPS)[number]

/** The side a group's file opens (a file in conflict: its working tree's). */
export const sideOfGroup = (group: SessionGitGroup): SessionGitSide => (group === "staged" ? "staged" : "unstaged")

/** How many files changed in all (conflicts, staged, unstaged), as the counts say. */
export const changedCount = (status: Pick<SessionGitStatus, "conflictCount" | "stagedCount" | "unstagedCount">) =>
  status.conflictCount + status.stagedCount + status.unstagedCount

/** The file a change leaves in the working tree is gone: nothing to open. */
export const isGone = (change: Pick<SessionGitChange, "kind" | "conflict">) =>
  change.kind === "deleted" || (change.kind === "conflict" && change.conflict === "bothDeleted")

/**
 * The path the Files tab and a file's tab know a repository file by: its
 * path relative to the session's working directory when the file is inside
 * it, or its absolute path on the device (the repository's root joined with
 * it) for any other, as a file's tab keeps a file outside the working
 * directory. Null when it names the working directory itself.
 */
export function sessionPathOf(status: Pick<SessionGitStatus, "root" | "workingDirectory">, path: string): string | null {
  const wd = status.workingDirectory
  if (wd === "") return path
  if (path === wd) return null
  if (path.startsWith(`${wd}/`)) return path.slice(wd.length + 1)
  return absoluteGitPath(status.root, path)
}

/** A repository file's absolute path on the device: the root joined with it. */
export function absoluteGitPath(root: string, path: string): string {
  return root.endsWith("/") ? `${root}${path}` : `${root}/${path}`
}

/** A short name for a commit, as git prints one: its first 7 characters. */
export const shortCommit = (commit: string) => commit.slice(0, 7)
