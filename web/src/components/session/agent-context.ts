import { createContext, useContext } from "react"

import { AGENT_DIALOG_PUSHED, agentDialogPath, sessionPath } from "@/lib/tree"

/**
 * A main session's agents, and its project's other main sessions, by name,
 * for the links its notes and agent tool cards make.
 */
export interface AgentLinks {
  projectId: string
  /** The main session whose page the links are on. */
  mainSessionId: string
  /** Its agents' names. */
  agents: ReadonlySet<string>
  /** The project's main sessions, archived ones included: session ids by name. */
  mainByName?: ReadonlyMap<string, string>
  /**
   * The links are in an agent's dialog, whose history entry has this state:
   * another agent's name shows that agent's dialog in its place.
   */
  inDialog?: { state: unknown }
}

export const AgentLinksContext = createContext<AgentLinks | null>(null)

/** Where a session's name leads, as a `Link`'s props. */
export interface SessionNameLink {
  to: string
  state?: unknown
  replace?: boolean
}

/**
 * Where the session with this name opens: an agent of the main session in
 * its dialog over the main session's page (pushed, so Back closes it; in
 * place of the dialog shown, from inside it), one of the project's main
 * sessions on its page; null when the view knows no such session, and in
 * an agent's dialog for its own main session.
 */
export function useSessionNameLink(name: string): SessionNameLink | null {
  const links = useContext(AgentLinksContext)
  if (!links || !name) return null
  if (links.agents.has(name)) {
    const to = agentDialogPath(links.projectId, links.mainSessionId, name)
    return links.inDialog ? { to, state: links.inDialog.state, replace: true } : { to, state: AGENT_DIALOG_PUSHED }
  }
  const sessionId = links.mainByName?.get(name)
  // In the dialog, its main session is the page under it: plain text, as in the dialog's notice.
  if (!sessionId || (links.inDialog && sessionId === links.mainSessionId)) return null
  return { to: sessionPath({ sessionId, projectId: links.projectId }) }
}
