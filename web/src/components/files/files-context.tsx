// What a main session's page tells its Files and file tabs: the session,
// its working directory's path (until a listing names it), what keeps its
// device's files from being read now, and how many of its turns have ended
// (each end reads again what the tabs show). It also tells
// `files-freshness.ts` whether a turn runs and whether the session has a
// terminal: what decides if a tab shown again reads again.

import { useLayoutEffect, useMemo, useState, type ReactNode } from "react"

import { useSessionTerminals } from "@/state/use-terminals"

import { forgetFilesActivity, setFilesActivity } from "./files-freshness"
import { SessionFilesContext, type FilesBlocker, type SessionFilesInfo } from "./files-info"

/**
 * Around a session page's panel. `busy`: a turn runs; each time it stops
 * running, `turnsEnded` counts one. `sessionId` null: the new session page
 * before it has a draft, which has no files (and tells none).
 */
export function SessionFiles({
  sessionId,
  title,
  device,
  cwd,
  blocker,
  busy,
  children,
}: {
  sessionId: string | null
  title: string
  device: string
  cwd: string
  blocker: FilesBlocker | null
  busy: boolean
  children: ReactNode
}) {
  const [wasBusy, setWasBusy] = useState(busy)
  const [turnsEnded, setTurnsEnded] = useState(0)
  if (wasBusy !== busy) {
    setWasBusy(busy)
    if (wasBusy) setTurnsEnded((n) => n + 1)
  }
  const info = useMemo(
    () => (sessionId === null ? null : { sessionId, title, device, cwd, blocker, turnsEnded }),
    [sessionId, title, device, cwd, blocker, turnsEnded],
  )
  // Before the tabs' content mounts and decides whether to read again.
  const terminals = useSessionTerminals(sessionId).length > 0
  useLayoutEffect(() => {
    if (sessionId !== null) setFilesActivity(sessionId, { busy, terminals })
  }, [sessionId, busy, terminals])
  useLayoutEffect(() => (sessionId === null ? undefined : () => forgetFilesActivity(sessionId)), [sessionId])
  return <SessionFilesContext.Provider value={info}>{children}</SessionFilesContext.Provider>
}

/** Provides `info` as is, for tests and the states panel's pieces. */
export function SessionFilesInfoProvider({ info, children }: { info: SessionFilesInfo; children: ReactNode }) {
  return <SessionFilesContext.Provider value={info}>{children}</SessionFilesContext.Provider>
}
