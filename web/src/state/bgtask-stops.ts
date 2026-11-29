// The Stops of background tasks asked for in this tab, per session, kept
// outside the session view so a stop under way still shows "Stopping…"
// after the page leaves the session and comes back. Entries end on their
// own: the task's end makes them moot (Stop shows only for running tasks),
// and timers clear them for a stop whose end never comes.

import { useSyncExternalStore } from "react"

import { isApiError } from "@/api/errors"
import type { BgTaskOutput } from "@/lib/session-events/bgtasks"

/**
 * How long Stop waits for the task's end after the server took the stop;
 * then it can be used again (the end may never come, say if the worker
 * went away meanwhile).
 */
export const STOP_WAIT_MS = 15_000

/**
 * How long Stop stays away for a task the server says doesn't run (its end
 * is on its way, or the server doesn't know the task yet), unless the task
 * writes something new first.
 */
export const NOT_RUNNING_MS = 10_000

export interface BgTaskStops {
  /** The tasks whose stop is under way, or was taken and their end hasn't come. */
  readonly stopping: ReadonlySet<string>
  /**
   * The tasks the server said don't run, with the output they showed then:
   * Stop stays away while it is still that output.
   */
  readonly notRunning: ReadonlyMap<string, BgTaskOutput | null>
}

const empty: BgTaskStops = { stopping: new Set(), notRunning: new Map() }
const states = new Map<string, BgTaskStops>()
const listeners = new Map<string, Set<() => void>>()
const timers = new Set<ReturnType<typeof setTimeout>>()

export const bgTaskStopsOf = (sessionId: string): BgTaskStops => states.get(sessionId) ?? empty

function update(sessionId: string, change: (s: BgTaskStops) => BgTaskStops) {
  const next = change(bgTaskStopsOf(sessionId))
  if (next.stopping.size === 0 && next.notRunning.size === 0) states.delete(sessionId)
  else states.set(sessionId, next)
  for (const listener of listeners.get(sessionId) ?? []) listener()
}

/**
 * Each entry's generation, by session, kind and task: a timer clears the
 * entry it was set for, not a newer one for the same task.
 */
const generations = new Map<string, number>()
const entryKey = (sessionId: string, kind: "stopping" | "notRunning", taskId: string) =>
  JSON.stringify([sessionId, kind, taskId])

/** A new entry: its generation. */
const begin = (key: string) => {
  const generation = (generations.get(key) ?? 0) + 1
  generations.set(key, generation)
  return generation
}

/** Runs `end` after `ms`, unless a newer entry replaced the one of `generation`. */
const later = (key: string, generation: number, ms: number, end: () => void) => {
  const timer = setTimeout(() => {
    timers.delete(timer)
    if (generations.get(key) !== generation) return
    generations.delete(key)
    end()
  }, ms)
  timers.add(timer)
}

const withoutStopping = (sessionId: string, taskId: string) =>
  update(sessionId, (s) => ({ ...s, stopping: new Set([...s.stopping].filter((id) => id !== taskId)) }))

const withoutNotRunning = (sessionId: string, taskId: string) =>
  update(sessionId, (s) => {
    const notRunning = new Map(s.notRunning)
    notRunning.delete(taskId)
    return { ...s, notRunning }
  })

/**
 * Asks to stop a task (`stop` sends the request). Taken, the task waits
 * for its end ("Stopping…") for at most `STOP_WAIT_MS`. Not found, Stop
 * stays away while the task shows `output` (for at most `NOT_RUNNING_MS`).
 * Any other failure goes to `onError`, unless the task ended meanwhile
 * (`stillRunning`).
 */
export function stopBgTask(
  sessionId: string,
  taskId: string,
  {
    stop,
    output,
    stillRunning,
    onError,
  }: {
    stop: () => Promise<void>
    output: BgTaskOutput | null
    stillRunning: () => boolean
    onError: (error: unknown) => void
  },
) {
  if (bgTaskStopsOf(sessionId).stopping.has(taskId)) return
  const stoppingKey = entryKey(sessionId, "stopping", taskId)
  const stopping = begin(stoppingKey)
  update(sessionId, (s) => ({ ...s, stopping: new Set(s.stopping).add(taskId) }))
  stop().then(
    () => later(stoppingKey, stopping, STOP_WAIT_MS, () => withoutStopping(sessionId, taskId)),
    (error: unknown) => {
      if (generations.get(stoppingKey) === stopping) generations.delete(stoppingKey)
      withoutStopping(sessionId, taskId)
      if (isApiError(error, "not_found")) {
        const key = entryKey(sessionId, "notRunning", taskId)
        const generation = begin(key)
        update(sessionId, (s) => ({ ...s, notRunning: new Map(s.notRunning).set(taskId, output) }))
        later(key, generation, NOT_RUNNING_MS, () => withoutNotRunning(sessionId, taskId))
      } else if (stillRunning()) onError(error)
    },
  )
}

export function useBgTaskStops(sessionId: string): BgTaskStops {
  return useSyncExternalStore(
    (listener) => {
      let set = listeners.get(sessionId)
      if (!set) listeners.set(sessionId, (set = new Set()))
      set.add(listener)
      return () => set.delete(listener)
    },
    () => bgTaskStopsOf(sessionId),
  )
}

/** Forgets every session's stops: tests. */
export function resetBgTaskStops() {
  for (const timer of timers) clearTimeout(timer)
  timers.clear()
  generations.clear()
  const ids = [...states.keys()]
  states.clear()
  for (const id of ids) for (const listener of listeners.get(id) ?? []) listener()
}
