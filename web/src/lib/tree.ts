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

/** The search parameter of a main session's page that names the agent its dialog shows. */
export const AGENT_PARAM = "agent"

/** The search that opens the dialog of the main session's agent `name`. */
export const agentSearch = (name: string) => `?${new URLSearchParams({ [AGENT_PARAM]: name }).toString()}`

/**
 * The history state of an entry pushed by opening an agent's dialog over
 * its main session's page, from that page: closing the dialog goes back to
 * the entry before, so Back afterwards doesn't open it again.
 */
export const AGENT_DIALOG_PUSHED = { agentDialogPushed: true } as const

/** Whether the history state is `AGENT_DIALOG_PUSHED`'s. */
export const pushedAgentDialog = (state: unknown) =>
  typeof state === "object" && state !== null && (state as { agentDialogPushed?: unknown }).agentDialogPushed === true

/** A main session's page with the dialog of its agent `name` open over it. */
export const agentDialogPath = (projectId: string, mainSessionId: string, name: string) =>
  `${sessionPath({ projectId, sessionId: mainSessionId })}${agentSearch(name)}`

/**
 * Where a session opens: a main session's page, or, for an agent, its
 * dialog over its main session's page.
 */
export function sessionLinkPath(session: Pick<SessionSummary, "sessionId" | "projectId" | "parentSessionId" | "name">): string {
  if (session.parentSessionId === "") return sessionPath(session)
  return agentDialogPath(session.projectId, session.parentSessionId, session.name)
}

/** The root of a project's pages; it redirects to the new session page. */
const projectRoot = (projectId: string) => `/p/${encodeURIComponent(projectId)}`

/** A project's new session page: the composer that starts a session in it. */
export const newSessionPath = (projectId: string) => `${projectRoot(projectId)}/new`

/** A project's sessions page: all of its sessions, archived ones too. */
export const projectSessionsPath = (projectId: string) => `${projectRoot(projectId)}/sessions`

export const projectSettingsPath = (projectId: string) => `${projectRoot(projectId)}/settings`

/** The project's pages that a tab of the panel shows too. */
export type ProjectPageKind = "ledger" | "issues" | "memory"

/** The address of a project's page of `kind` with nothing chosen: its Ledger's, its issues', its memory's. */
export const projectPageRoot = (projectId: string, kind: ProjectPageKind) => `${projectRoot(projectId)}/${kind}`

/**
 * Which of `projectId`'s pages an address of the app is, and what follows
 * the page's own address (`/D12?view=history`); null for any other address.
 */
export function projectPageOf(projectId: string, to: string): { kind: ProjectPageKind; rest: string } | null {
  let url: URL
  try {
    url = new URL(to, "http://app.invalid")
  } catch {
    return null
  }
  if (url.origin !== "http://app.invalid") return null
  for (const kind of ["ledger", "issues", "memory"] as const) {
    const root = projectPageRoot(projectId, kind)
    if (url.pathname === root || url.pathname.startsWith(`${root}/`)) return { kind, rest: `${url.pathname.slice(root.length)}${url.search}` }
  }
  return null
}

/** A project's ledger page, with no decision selected. */
export const ledgerPath = (projectId: string) => projectPageRoot(projectId, "ledger")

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
