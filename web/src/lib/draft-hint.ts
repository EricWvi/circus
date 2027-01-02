// Which session is each project's draft (`SessionDetails.draft`), as this
// browser last learned it. The new session page shows the draft's tabs as
// they were from its first frame, before GetDraftSession answers, so the
// tab row doesn't come in a beat late; the answer then decides (and
// corrects this). Nothing else trusts it.

export const DRAFT_HINTS_KEY = "circus.draftSessions"
/** How many projects' drafts are remembered; past it the ones learned longest ago go. */
const MAX = 100

type Hints = [string, string][]

function read(): Hints {
  try {
    const value: unknown = JSON.parse(window.localStorage.getItem(DRAFT_HINTS_KEY) ?? "[]")
    return Array.isArray(value)
      ? value.filter((e): e is [string, string] => Array.isArray(e) && typeof e[0] === "string" && typeof e[1] === "string")
      : []
  } catch {
    return []
  }
}

/** The project's draft as last learned; null when none is known. */
export function draftHint(projectId: string): string | null {
  return read().find(([p]) => p === projectId)?.[1] ?? null
}

/** Notes the project's draft, or that it has none (null). */
export function rememberDraft(projectId: string, sessionId: string | null) {
  const hints = read()
  const before = hints.find(([p]) => p === projectId)?.[1] ?? null
  if (before === sessionId) return
  const rest = hints.filter(([p]) => p !== projectId)
  const next = sessionId === null ? rest : [...rest, [projectId, sessionId] as [string, string]].slice(-MAX)
  try {
    if (next.length === 0) window.localStorage.removeItem(DRAFT_HINTS_KEY)
    else window.localStorage.setItem(DRAFT_HINTS_KEY, JSON.stringify(next))
  } catch {
    // Not kept where storage is unavailable.
  }
}
