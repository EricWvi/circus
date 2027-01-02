// The request key of a session start, per project, until the start
// succeeds. A start that failed and is sent again reuses the key, so the
// server creates its session once even if the failed request got through;
// the key outlives the new session page, so this holds after leaving the page
// and coming back too. The server matches a retry by location index,
// config (model, effort, permission mode and speed) and whether the
// session is an orchestrator, so a start in another location, or in a
// different location now at the same index (edited elsewhere meanwhile),
// or with another model, effort, permission mode, speed or
// orchestrator choice, takes a key of its own.

import type { Effort, Speed } from "@/api/types"
import { randomUuid } from "@/lib/uuid"

interface StartKey {
  key: string
  locationIndex: number
  /** The location's device and path, and the config asked for. */
  location: string
}

const pending = new Map<string, StartKey>()

/** What a start asks for besides its location. */
export interface StartConfig {
  model: string
  /** Unset for a model without efforts. */
  effort?: Effort
  permissionMode: string
  speed: Speed
  orchestrator: boolean
  /** The project's draft the session is made of; unset without one. */
  draftSessionId?: string
}

/**
 * The key for starting a session at `location`, the one at `locationIndex`
 * of the project, with `config`.
 */
export function startKey(
  projectId: string,
  locationIndex: number,
  location: { device: string; path: string },
  config: StartConfig,
): string {
  const where = JSON.stringify([
    location.device,
    location.path,
    config.model,
    config.effort ?? "",
    config.permissionMode,
    config.speed,
    config.orchestrator,
    config.draftSessionId ?? "",
  ])
  const current = pending.get(projectId)
  if (current && current.locationIndex === locationIndex && current.location === where) return current.key
  const next = { key: randomUuid(), locationIndex, location: where }
  pending.set(projectId, next)
  return next.key
}

/**
 * The start is over (its session exists) or its key can't be used again
 * (the server says it belongs to another request): the next start is a new one.
 */
export function forgetStartKey(projectId: string): void {
  pending.delete(projectId)
}

/** Forgets every key; for tests. */
export function forgetAllStartKeys(): void {
  pending.clear()
}
