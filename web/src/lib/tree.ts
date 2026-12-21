import type { Location, Project, SessionSummary } from "@/api/types"

export interface ProjectNode {
  project: Project
  /** Its sessions, most recent activity first. */
  sessions: SessionSummary[]
}

export function buildTree(projects: Project[], sessions: SessionSummary[]): ProjectNode[] {
  return projects.map((project) => ({
    project,
    sessions: sessions
      .filter((s) => s.projectId === project.projectId)
      .sort((a, b) => b.lastActivityAtUnixMs - a.lastActivityAtUnixMs),
  }))
}

export function sessionPath(session: Pick<SessionSummary, "sessionId" | "projectId">): string {
  return `/p/${encodeURIComponent(session.projectId)}/s/${encodeURIComponent(session.sessionId)}`
}

/** The root of a project's pages; it redirects to the new session page. */
const projectRoot = (projectId: string) => `/p/${encodeURIComponent(projectId)}`

/** A project's new session page: the composer that starts a session in it. */
export const newSessionPath = (projectId: string) => `${projectRoot(projectId)}/new`

/** A project's sessions page: all of its sessions, archived ones too. */
export const projectSessionsPath = (projectId: string) => `${projectRoot(projectId)}/sessions`

export const projectSettingsPath = (projectId: string) => `${projectRoot(projectId)}/settings`

/** A project's ledger page, with no decision selected. */
export const ledgerPath = (projectId: string) => `${projectRoot(projectId)}/ledger`

/**
 * A decision's page; `at` shows it as of that commit, `history` its
 * versions instead of its body.
 */
export function decisionPath(
  projectId: string,
  number: number,
  { at, history = false }: { at?: string; history?: boolean } = {},
): string {
  const query = new URLSearchParams()
  if (at) query.set("at", at)
  if (history) query.set("view", "history")
  const search = query.toString()
  return `${ledgerPath(projectId)}/D${number}${search ? `?${search}` : ""}`
}

/** The highest decision number (a uint32). */
export const MAX_DECISION_NUMBER = 0xffffffff

/**
 * The number in a decision's path segment ("D12"), or null when it isn't
 * one. Leading zeros, a lowercase "d" and surrounding spaces are accepted
 * here ("D012", "d12" and "D12 " are 12); the page then moves to the
 * canonical path.
 */
export function parseDecisionSegment(segment: string | undefined): number | null {
  const digits = /^[Dd]([0-9]{1,12})$/.exec((segment ?? "").trim())?.[1]
  if (digits === undefined) return null
  const number = Number(digits)
  return number <= MAX_DECISION_NUMBER ? number : null
}

/** A project's memory page: its files, or (`history`) its commits. */
export const memoryPath = (projectId: string, { history = false }: { history?: boolean } = {}) =>
  `${projectRoot(projectId)}/memory${history ? "?view=history" : ""}`

/** A memory file's page; `at` shows it as of that commit. */
export function memoryFilePath(projectId: string, path: string, { at }: { at?: string } = {}): string {
  return `${projectRoot(projectId)}/memory/${encodeURIComponent(path)}${at ? `?at=${encodeURIComponent(at)}` : ""}`
}

/** A project's issue list; `search` keeps its filters ("?state=closed"). */
export const issuesPath = (projectId: string, search = "") => `${projectRoot(projectId)}/issues${search}`

/** An issue's page. */
export const issuePath = (projectId: string, number: number) => `${issuesPath(projectId)}/${number}`

/** The highest issue number this client handles exactly. */
export const MAX_ISSUE_NUMBER = Number.MAX_SAFE_INTEGER

/**
 * The number in an issue's path segment ("12"), or null when it isn't one.
 * Leading zeros and surrounding spaces are accepted ("012" is 12); the
 * page then moves to the canonical path.
 */
export function parseIssueSegment(segment: string | undefined): number | null {
  const digits = /^[0-9]{1,16}$/.exec((segment ?? "").trim())?.[0]
  if (digits === undefined) return null
  const number = Number(digits)
  return number >= 1 && number <= MAX_ISSUE_NUMBER ? number : null
}

/**
 * The navigation state that opens a project's new session page with a
 * location chosen (by value: the project's locations may have moved).
 */
export const newSessionState = (location: Location) => ({ newSessionAt: location })

/** The location `newSessionState` chose, from a navigation's state; null without one. */
export function newSessionLocation(state: unknown): Location | null {
  if (typeof state !== "object" || state === null) return null
  const at = (state as { newSessionAt?: unknown }).newSessionAt
  if (typeof at !== "object" || at === null) return null
  const { device, path } = at as { device?: unknown; path?: unknown }
  return typeof device === "string" && typeof path === "string" ? { device, path } : null
}
