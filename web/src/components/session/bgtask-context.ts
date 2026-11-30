import { createContext, useContext } from "react"

import type { BgTaskOutput, BgTasks } from "@/lib/session-events/bgtasks"

/**
 * What the conversation's cards and rows need of the session's background
 * tasks: their state (`Transcript.bgtasks`) and stopping one. Provided by
 * the session view; without it, background Bash calls show as plain Bash
 * calls.
 */
export interface BgTaskView {
  tasks: BgTasks
  /** The tasks whose Stop was asked for, until they end. */
  stopping: ReadonlySet<string>
  /**
   * The tasks the server said don't run, with the output they showed then:
   * no Stop while they still show it (see `state/bgtask-stops.ts`).
   */
  notRunning: ReadonlyMap<string, BgTaskOutput | null>
  /** Why Stop can't be used now; null when it can. */
  stopDisabledReason: string | null
  onStop: (taskId: string) => void
}

export const BgTaskContext = createContext<BgTaskView | null>(null)

export const useBgTasks = () => useContext(BgTaskContext)
