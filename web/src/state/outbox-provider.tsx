import { useQueryClient } from "@tanstack/react-query"
import { useState, type ReactNode } from "react"

import { useClient } from "@/api/context"
import { invalidateSession } from "@/api/hooks"
import { queryKeys } from "@/api/query-client"

import { createOutbox } from "./outbox"
import { OutboxContext } from "./outbox-context"
import { forgetSentSpeed } from "./model-selections"
import { sessionWatches } from "./session-watch-cache"

/** Holds the messages being sent. Mount it per signed-in user. */
export function OutboxProvider({ children }: { children: ReactNode }) {
  const client = useClient()
  const queryClient = useQueryClient()
  const [outbox] = useState(() =>
    createOutbox(client.sessions, {
      // Messaged here: its stream goes on once its page leaves.
      onSending: (sessionId) => sessionWatches.markWorking({ client, queryClient }, sessionId),
      // A sent message moves the session's activity, and the first one names it.
      // A speed it carried, waiting in the composer, is the session's now:
      // shown as the session's from its next read on, also after a retry.
      onSent: (sessionId, { speed }) => {
        invalidateSession(queryClient, sessionId)
        if (speed === undefined) return
        void queryClient
          .refetchQueries({ queryKey: queryKeys.session(sessionId) })
          .then(() => forgetSentSpeed(sessionId, speed))
      },
    }),
  )
  return <OutboxContext.Provider value={outbox}>{children}</OutboxContext.Provider>
}
