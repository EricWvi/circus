// The model and effort each session's composer has selected in this tab,
// in memory (and a Codex main session's permission mode and fast mode):
// choosing one changes nothing anywhere else. A message sent from the
// composer carries the selection (see `outbox.ts`); until one is chosen
// here, a session shows its own, the values of the last message sent with
// them.

import { useSyncExternalStore } from "react"

import type { SessionDetails } from "@/api/types"
import type { ModelChoice } from "@/lib/models"

const selections = new Map<string, ModelChoice>()
const listeners = new Map<string, Set<() => void>>()

function choose(sessionId: string, base: ModelChoice, change: Partial<ModelChoice>) {
  selections.set(sessionId, { ...base, ...change })
  for (const listener of listeners.get(sessionId) ?? []) listener()
}

/** The session's selection, and a way to change it. */
export function useModelSelectionOf(
  session: Pick<SessionDetails, "sessionId" | "model" | "effort" | "agent" | "parentSessionId" | "permissionMode" | "fast">,
): [ModelChoice, (change: Partial<ModelChoice>) => void] {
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
  // Only a Codex main session's composer changes its permission mode and fast mode.
  const codexMain = session.agent === "codex" && session.parentSessionId === ""
  const selection =
    chosen ??
    (codexMain
      ? { model: session.model, effort: session.effort, permissionMode: session.permissionMode, fast: session.fast }
      : { model: session.model, effort: session.effort })
  return [selection, (change) => choose(sessionId, selection, change)]
}

/**
 * What a message carries of the selection: the model and effort always;
 * a Codex main session's permission mode and fast mode only where they
 * differ from the session's, so a tab that didn't change them never
 * reverts a change made elsewhere, and the worker isn't asked to update
 * its settings on every turn.
 */
export function choiceToSend(
  session: Pick<SessionDetails, "permissionMode" | "fast">,
  { permissionMode, fast, ...choice }: ModelChoice,
): ModelChoice {
  return {
    ...choice,
    ...(permissionMode !== undefined && permissionMode !== session.permissionMode ? { permissionMode } : {}),
    ...(fast !== undefined && fast !== session.fast ? { fast } : {}),
  }
}

/** Forgets every selection; for tests. */
export function resetModelSelections() {
  selections.clear()
}
