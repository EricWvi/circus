// The mock's SessionGitService: each session's location has the demo
// repository of `session-git-demo.ts`, made the first time it is read. It
// refuses as the server does, with its reasons and in its order: a
// malformed path or side, a session not the user's, an agent's, an
// archived one, one whose device is offline, one whose folder isn't
// ready; then the device's own: no git, no repository (a diff; the status
// says so in its answer), a path with no change on that side. A status
// lists at most `MAX_GIT_CHANGES` files, conflicts first, the counts
// whole. Presets make the reads slow (`gitslow`: four seconds each) or
// fail (`gitfail`: the server's own failure), or take git off the devices
// (`nogit`).

import { ApiError } from "../errors"
import { MAX_GIT_CHANGES, SESSION_GIT_REASONS as R } from "../session-git"
import type { SessionGitChange, SessionGitService, SessionGitStatus } from "../types"
import { demoRepository, hunksOf, type DemoChange, type DemoRepository, type MockGitMode } from "./session-git-demo"
import type { MockSession } from "./sessions"
import type { MockState } from "./state"

/** How the devices read their repositories: as they should, slowly, failing, without git, or refused by Git (another user's). */
export type MockGitReads = "ok" | "slow" | "fail" | "noGit" | "unsafe"

/** How long a slow read takes (`gitslow`). */
export const SLOW_GIT_MS = 4_000

export interface MockSessionGitOptions {
  state: MockState
  /** One of the signed-in user's sessions (throws not_found). */
  ownSession: (sessionId: string) => MockSession
  latency: () => number
  /** What the repositories hold (default: the demo's changes). */
  mode?: MockGitMode
  reads?: MockGitReads
}

const encoder = new TextEncoder()

const refusal = (code: ConstructorParameters<typeof ApiError>[0], message: string, reason?: string) =>
  new ApiError(code, message, undefined, reason ? { reason } : undefined)

const sleep = (ms: number, signal?: AbortSignal) =>
  new Promise<void>((done) => {
    const timer = setTimeout(done, ms)
    signal?.addEventListener(
      "abort",
      () => {
        clearTimeout(timer)
        done()
      },
      { once: true },
    )
  })

/** A repository path as the contract takes it: 1 to 4096 bytes, `/`-separated, no empty, `.` or `..` component, no NUL. */
const wellFormed = (path: string) =>
  path !== "" && encoder.encode(path).length <= 4096 && !path.includes("\0") && path.split("/").every((c) => c !== "" && c !== "." && c !== "..")

export function createMockSessionGit({ state, ownSession, latency, mode = "changes", reads = "ok" }: MockSessionGitOptions): SessionGitService {
  const ownerOf = (s: MockSession) => state.projects.find((p) => p.projectId === s.projectId)?.owner
  const deviceOnline = (s: MockSession) => state.devices.some((d) => d.owner === ownerOf(s) && d.name === s.device && d.online)
  const folderReady = (s: MockSession) => !s.workspace || s.workspace.state === "ready" || s.workspace.state === "unspecified"

  // One repository per location, as made the first time it is read.
  const repositories = new Map<string, DemoRepository | null>()
  const repositoryOf = (s: MockSession) => {
    if (!repositories.has(s.cwd)) repositories.set(s.cwd, demoRepository(s.cwd, mode))
    return repositories.get(s.cwd)!
  }

  /** The session's repository, as far as it may be read: throws its refusal otherwise, in the server's order. */
  async function readable(sessionId: string, signal?: AbortSignal): Promise<DemoRepository | null> {
    let session: MockSession
    try {
      session = ownSession(sessionId)
    } catch {
      throw refusal("not_found", "session not found", "NOT_FOUND")
    }
    if (session.parentSessionId) throw refusal("invalid_argument", "git is shown for main sessions", R.mainSessionOnly)
    if (session.archivedAtUnixMs !== undefined) throw refusal("failed_precondition", "the session is archived", R.sessionArchived)
    if (!deviceOnline(session)) throw refusal("unavailable", `device ${session.device} is offline`, R.deviceOffline)
    if (!folderReady(session)) throw refusal("failed_precondition", "the session's folder isn't ready", R.folderNotReady)
    await sleep(reads === "slow" ? SLOW_GIT_MS : latency(), signal)
    if (signal?.aborted) throw new ApiError("canceled", "The read was canceled.")
    if (reads === "fail") throw refusal("internal", "git status: exit status 128", "INTERNAL")
    if (reads === "noGit") throw refusal("failed_precondition", 'exec: "git": executable file not found in $PATH', R.unavailable)
    if (reads === "unsafe") throw refusal("failed_precondition", `fatal: detected dubious ownership in repository at '${session.cwd}'`, R.unsafeRepository)
    return repositoryOf(session)
  }

  return {
    status: async ({ sessionId, summaryOnly = false, signal }) => {
      const repo = await readable(sessionId, signal)
      if (!repo) return noRepository()
      let left = summaryOnly ? 0 : MAX_GIT_CHANGES
      const listed = (group: DemoChange[]): SessionGitChange[] => {
        const taken = group.slice(0, left).map((c) => structuredClone(c.change))
        left -= taken.length
        return taken
      }
      const conflicts = listed(repo.conflicts)
      const staged = listed(repo.staged)
      const unstaged = listed(repo.unstaged)
      const counts = { conflictCount: repo.conflicts.length, stagedCount: repo.staged.length, unstagedCount: repo.unstaged.length }
      return {
        repository: true,
        root: repo.root,
        workingDirectory: repo.workingDirectory,
        head: { ...repo.head },
        operation: repo.operation,
        conflicts,
        staged,
        unstaged,
        ...counts,
        truncated: conflicts.length + staged.length + unstaged.length < counts.conflictCount + counts.stagedCount + counts.unstagedCount,
      }
    },
    diff: async ({ sessionId, path, side, signal }) => {
      if (!wellFormed(path) || (side !== "staged" && side !== "unstaged")) throw refusal("invalid_argument", "malformed path", R.invalidPath)
      const repo = await readable(sessionId, signal)
      if (!repo) throw refusal("failed_precondition", "not a git repository", R.notRepository)
      const groups = side === "staged" ? [repo.staged] : [repo.conflicts, repo.unstaged]
      const found = groups.flat().find((c) => c.change.path === path)
      if (!found || found.gone) throw refusal("not_found", `${path} has no change on this side`, R.pathNotChanged)
      return {
        change: structuredClone(found.change),
        old: { ...found.old },
        new: { ...found.new },
        hunks: hunksOf(found.old, found.new),
        version: `${path}:${side}:${found.old.sizeBytes}:${found.new.sizeBytes}`,
      }
    },
  }
}

function noRepository(): SessionGitStatus {
  return {
    repository: false,
    root: "",
    workingDirectory: "",
    head: { branch: "", commit: "", upstream: "" },
    operation: "none",
    conflicts: [],
    staged: [],
    unstaged: [],
    conflictCount: 0,
    stagedCount: 0,
    unstagedCount: 0,
    truncated: false,
  }
}
