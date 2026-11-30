import { useQueryClient } from "@tanstack/react-query"
import { useEffect } from "react"

import { useClient } from "@/api/context"
import type { SessionDetails } from "@/api/types"
import {
  chooseModel,
  settleModelChanges,
  useModelChangesOf,
  type ModelChoice,
} from "@/state/model-changes"

/**
 * The session's model and effort as its view shows them, and changes of
 * them (see `state/model-changes.ts`): one request at a time, the latest
 * choice shown at once, and a choice made meanwhile sent next, also once
 * the view is gone. A failure goes to `onError` once a view shows it.
 */
export function useModelChanges(
  session: SessionDetails,
  onError: (error: unknown) => void,
) {
  const client = useClient()
  const queryClient = useQueryClient()
  const changes = useModelChangesOf(session.sessionId)
  const current: ModelChoice = { model: session.model, effort: session.effort }
  // A confirmed change shows until the session's read is newer than the one it was answered over.
  const confirmedShown = !changes.changing && changes.choice !== null && changes.until === session
  const choice = changes.changing || confirmedShown ? changes.choice! : current

  const { sessionId } = session
  const stale = !changes.changing && changes.choice !== null && !confirmedShown
  useEffect(() => {
    if (stale) settleModelChanges(sessionId, "confirmed")
  }, [stale, sessionId])
  useEffect(() => {
    if (changes.error === null) return
    onError(changes.error)
    settleModelChanges(sessionId, "error")
  }, [changes.error, onError, sessionId])

  return {
    model: choice.model,
    effort: choice.effort,
    /** A change is under way: a message sent now could start a turn with the old model. */
    changing: changes.changing,
    choose(change: Partial<ModelChoice>) {
      chooseModel({ client, queryClient, agent: session.agent }, sessionId, choice, change)
    },
  }
}
