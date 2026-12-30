// What a main session's page tells its Files and file tabs: the session,
// its working directory's path (until a listing names it), what keeps its
// device's files from being read now, and how many of its turns have ended
// (each end reads again what the tabs show).

import { useMemo, useState, type ReactNode } from "react"

import { SessionFilesContext, type FilesBlocker, type SessionFilesInfo } from "./files-info"

/**
 * Around a session page's panel. `enabled`: a main session's page; an
 * agent's has no Files tab, and this only renders its children. `busy`: a
 * turn runs; each time it stops running, `turnsEnded` counts one.
 */
export function SessionFiles({
  sessionId,
  title,
  device,
  cwd,
  enabled,
  blocker,
  busy,
  children,
}: {
  sessionId: string
  title: string
  device: string
  cwd: string
  enabled: boolean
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
  const info = useMemo(() => ({ sessionId, title, device, cwd, blocker, turnsEnded }), [sessionId, title, device, cwd, blocker, turnsEnded])
  if (!enabled) return children
  return <SessionFilesContext.Provider value={info}>{children}</SessionFilesContext.Provider>
}

/** Provides `info` as is, for tests and the states panel's pieces. */
export function SessionFilesInfoProvider({ info, children }: { info: SessionFilesInfo; children: ReactNode }) {
  return <SessionFilesContext.Provider value={info}>{children}</SessionFilesContext.Provider>
}
