// The model and effort each session's composer has selected in this tab,
// in memory: choosing one changes nothing anywhere else. A message sent from the
// composer carries the selection (see `outbox.ts`); until one is chosen
// here, a session shows its own, the values of the last message sent with
// them. The selection marks an effort the user picked in the composer, the
// one choice of effort new sessions keep.

import { useSyncExternalStore } from "react"

import type { SessionDetails } from "@/api/types"
import type { ModelChoice } from "@/lib/models"

/** A composer's selection: `effortChosen` while its effort is one the user picked here. */
export interface ComposerChoice extends ModelChoice {
  effortChosen?: boolean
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

/** Forgets every selection; for tests. */
export function resetModelSelections() {
  selections.clear()
}
