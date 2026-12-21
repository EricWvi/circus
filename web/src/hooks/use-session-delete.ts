import { useEffect, useRef } from "react"
import { matchPath, useLocation, useNavigate } from "react-router"

import { useDeleteSession } from "@/api/hooks"
import { projectSessionsPath } from "@/lib/tree"

/** The route of a session's page. */
const SESSION_ROUTE = "/p/:projectId/s/:sessionId"

/**
 * What to do once a session of `projectId` is deleted: go to the project's
 * sessions page when that session's page is the one showing. When the user went
 * elsewhere while the delete was under way, the page that started it is
 * gone and they stay where they are.
 */
export function useLeaveDeletedSession(projectId: string): (deletedSessionId: string) => void {
  const navigate = useNavigate()
  const location = useLocation()
  const here = useRef<string | null>(location.pathname)
  useEffect(() => {
    here.current = location.pathname
    return () => {
      here.current = null
    }
  }, [location.pathname])
  return (deleted) => {
    const match = here.current === null ? null : matchPath(SESSION_ROUTE, here.current)
    if (match?.params.sessionId === deleted) void navigate(projectSessionsPath(projectId))
  }
}

/**
 * Deletes a session of `projectId`, then goes to the project's sessions
 * page while the deleted session's page still shows. Held by the session's
 * page, not by a dialog: once the server has the session deleting, its
 * stream ends and the menu and the broken card go, the dialog with them,
 * before the delete is answered.
 */
export function useSessionDelete(projectId: string) {
  const leave = useLeaveDeletedSession(projectId)
  return useDeleteSession({ onDeleted: leave })
}

/** A session page's delete. */
export type SessionDelete = ReturnType<typeof useSessionDelete>
