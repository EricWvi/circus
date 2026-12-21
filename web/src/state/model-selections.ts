// The model and effort each session's composer has selected in this tab,
// in memory: choosing one changes nothing anywhere else. A message sent from the
// composer carries the selection (see `outbox.ts`); until one is chosen
// here, a session shows its own, the values of the last message sent with
// them. The selection marks an effort and a speed the user picked in the
// composer, the only choices of them new sessions keep. A speed picked
// while another model than the session's is selected waits here for the
// message that switches to it; the session's own speed is the session's.

import { useSyncExternalStore } from "react"

import type { SessionDetails, Speed } from "@/api/types"
import type { ModelChoice } from "@/lib/models"

/**
 * A composer's selection: `effortChosen` while its effort is one the user
 * picked here; `speedChosen`, the speed the user last picked here; `speed`,
 * a speed waiting for the next message.
 */
export interface ComposerChoice extends ModelChoice {
  effortChosen?: boolean
  speedChosen?: Speed
}

const selections = new Map<string, ComposerChoice>()
const listeners = new Map<string, Set<() => void>>()

function choose(sessionId: string, base: ComposerChoice, change: Partial<ComposerChoice>) {
  selections.set(sessionId, { ...base, ...change })
  for (const listener of listeners.get(sessionId) ?? []) listener()
}

/** The session's selection, and a way to change it. */
export function useModelSelectionOf(
  session: Pick<SessionDetails, "sessionId" | "model" | "effort">,
): [ComposerChoice, (change: Partial<ComposerChoice>) => void] {
  const { sessionId } = session
  const chosen = useSyncExternalStore(
    (listener) => {
      const own = listeners.get(sessionId) ?? new Set()
      listeners.set(sessionId, own)
      own.add(listener)
      return () => {
        own.delete(listener)
        if (own.size === 0) listeners.delete(sessionId)
      }
    },
    () => selections.get(sessionId),
  )
  const selection = chosen ?? { model: session.model, effort: session.effort }
  return [selection, (change) => choose(sessionId, selection, change)]
}

/**
 * Forgets the speed waiting for the next message once a message took it:
 * the session's own speed shows from then on. A speed picked again since
 * stays.
 */
export function forgetSentSpeed(sessionId: string, speed: Speed) {
  const selection = selections.get(sessionId)
  if (selection?.speed !== speed) return
  choose(sessionId, selection, { speed: undefined })
}

/** Forgets every selection; for tests. */
export function resetModelSelections() {
  selections.clear()
}
