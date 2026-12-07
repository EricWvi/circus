import { createContext, useContext } from "react"

import { sessionPath } from "@/lib/tree"

/** A main session's agents by name, for the links its notes and agent tool cards make. */
export interface AgentLinks {
  projectId: string
  /** Agent session ids by agent name. */
  byName: ReadonlyMap<string, string>
}

export const AgentLinksContext = createContext<AgentLinks | null>(null)

/** The page of the main session's agent with this name; null when the view knows no such agent. */
export function useAgentPath(name: string): string | null {
  const links = useContext(AgentLinksContext)
  const sessionId = name ? links?.byName.get(name) : undefined
  return links && sessionId ? sessionPath({ sessionId, projectId: links.projectId }) : null
}
