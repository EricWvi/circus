// Keep unsent choices in this tab. After SendMessage the session supplies
// the model and effort again, including changes reported by the CLI.
// A speed picked for another model waits for the message that switches to it.

import { useSyncExternalStore } from "react"

import type { SessionDetails, Speed } from "@/api/types"
import type { ModelChoice } from "@/lib/models"

/**
 * Only explicit edits live here. The session supplies each unedited field.
 * A speed waiting for the next message is separate from the last speed picked.
 */
export interface ComposerChoice extends ModelChoice {
  speedChosen?: Speed
}

const selections = new Map<string, Partial<ComposerChoice>>()
const listeners = new Map<string, Set<() => void>>()

function choose(sessionId: string, change: Partial<ComposerChoice>) {
  selections.set(sessionId, { ...selections.get(sessionId), ...change })
  for (const listener of listeners.get(sessionId) ?? []) listener()
}

/** The session's selection, and a way to change it. */
export function useModelSelectionOf(
  session: Pick<SessionDetails, "sessionId" | "model" | "effort">,
): [ComposerChoice & { effortChosen: boolean }, (change: Partial<ComposerChoice>) => void] {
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
  const selection = {
    ...chosen,
    model: chosen?.model ?? session.model,
    effort: chosen?.effort ?? session.effort,
    effortChosen: chosen?.effort !== undefined,
  }
  return [selection, (change) => choose(sessionId, change)]
}

/** Release only the choices this message carried. Keep newer edits in this tab. */
export function forgetSentSelection(sessionId: string, sent: Partial<ModelChoice>) {
  const selection = selections.get(sessionId)
  if (!selection) return
  const change: Partial<ComposerChoice> = {}
  if (sent.model !== undefined && selection.model === sent.model) change.model = undefined
  if (sent.effort !== undefined && selection.effort === sent.effort) change.effort = undefined
  if (sent.speed !== undefined && selection.speed === sent.speed && selection.model === sent.model) change.speed = undefined
  if (Object.keys(change).length > 0) choose(sessionId, change)
}

/** Forgets every selection; for tests. */
export function resetModelSelections() {
  selections.clear()
}
