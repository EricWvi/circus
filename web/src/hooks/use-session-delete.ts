import { useEffect, useRef } from "react"
import { matchPath, useLocation, useNavigate } from "react-router"

import { useDeleteSession } from "@/api/hooks"
import { projectPath } from "@/lib/tree"

/** The route of a session's page. */
const SESSION_ROUTE = "/p/:projectId/s/:sessionId"

/**
 * Deletes a session of `projectId`, then goes to the project while the
 * deleted session's page still shows. Held by the session's page, not by a
 * dialog: once the server has the session deleting, its stream ends and
 * the menu and the broken card go, the dialog with them, before the
 * delete is answered.
 */
export function useSessionDelete(projectId: string) {
  const navigate = useNavigate()
  // Where the page is now. When the user went elsewhere while the delete
  // was under way, this page is gone (it shows one session) and they stay
  // where they are.
  const location = useLocation()
  const here = useRef<string | null>(location.pathname)
  useEffect(() => {
    here.current = location.pathname
    return () => {
      here.current = null
    }
  }, [location.pathname])
  return useDeleteSession({
    onDeleted: (deleted) => {
      const match = here.current === null ? null : matchPath(SESSION_ROUTE, here.current)
      if (match?.params.sessionId === deleted) void navigate(projectPath(projectId))
    },
  })
}

/** A session page's delete. */
export type SessionDelete = ReturnType<typeof useSessionDelete>
