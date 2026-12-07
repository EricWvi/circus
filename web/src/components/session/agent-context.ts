import { createContext, useContext } from "react"

import { sessionPath } from "@/lib/tree"

/**
 * A main session's agents, and its project's other main sessions, by name,
 * for the links its notes and agent tool cards make.
 */
export interface AgentLinks {
  projectId: string
  /** Agent session ids by agent name. */
  byName: ReadonlyMap<string, string>
  /** The project's main sessions, archived ones included: session ids by name. */
  mainByName?: ReadonlyMap<string, string>
}

export const AgentLinksContext = createContext<AgentLinks | null>(null)

/**
 * The page of the session with this name, an agent of the main session or
 * one of the project's main sessions; null when the view knows no such
 * session.
 */
export function useSessionNamePath(name: string): string | null {
  const links = useContext(AgentLinksContext)
  const sessionId = name ? (links?.byName.get(name) ?? links?.mainByName?.get(name)) : undefined
  return links && sessionId ? sessionPath({ sessionId, projectId: links.projectId }) : null
}
