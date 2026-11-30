// Changes of sessions' models and efforts asked for in this tab, one
// request at a time per session, kept outside the session view: a change
// under way, and the choice that waits for it, still reach the server and
// the stored selection after the page leaves the session.

import type { QueryClient } from "@tanstack/react-query"
import { useSyncExternalStore } from "react"

import { ApiError } from "@/api/errors"
import { invalidateSession } from "@/api/hooks"
import { queryKeys } from "@/api/query-client"
import type { AgentKind, CircusClient, Effort, SessionDetails } from "@/api/types"
import { saveSelection } from "@/lib/models"

/** How long a change may take before it counts as failed and waiting messages go. */
export const MODEL_CHANGE_TIMEOUT_MS = 15_000

/** A session's model and effort. */
export interface ModelChoice {
  model: string
  effort: Effort
}

export const sameChoice = (a: ModelChoice, b: ModelChoice) => a.model === b.model && a.effort === b.effort

/** The server answered a change with other values than asked for, again or unchanged. */
export class ModelChangeNotApplied extends Error {
  constructor() {
    super("the server did not apply the model change")
  }
}

/**
 * A session's changes as the view shows them: the latest choice while a
 * change is under way (`changing`), and once the server has it, until the
 * session's read (`until`, the read cached before the answer) gives way to
 * the answer. A failure waits in `error` for a view to show it.
 */
export interface ModelChanges {
  choice: ModelChoice | null
  changing: boolean
  until: unknown
  error: unknown
}

const idle: ModelChanges = { choice: null, changing: false, until: undefined, error: null }
const states = new Map<string, ModelChanges>()
const listeners = new Map<string, Set<() => void>>()
/** The latest choice not yet sent, per session with a change under way. */
const wanted = new Map<string, ModelChoice>()
/** What waits for a session's change under way to settle. */
const waiters = new Map<string, (() => void)[]>()

export const modelChangesOf = (sessionId: string): ModelChanges => states.get(sessionId) ?? idle

function set(sessionId: string, next: ModelChanges) {
  if (next === idle || (!next.choice && !next.error)) states.delete(sessionId)
  else states.set(sessionId, next)
  for (const listener of listeners.get(sessionId) ?? []) listener()
  if (!next.changing) settle(sessionId)
}

function settle(sessionId: string) {
  const waiting = waiters.get(sessionId)
  waiters.delete(sessionId)
  for (const resolve of waiting ?? []) resolve()
}

/**
 * Resolves once the session has no change under way: at once without one,
 * else when it is confirmed, fails or times out. A message waits for it,
 * so that its turn runs with the new model.
 */
export function modelChangeSettled(sessionId: string): Promise<void> {
  if (!modelChangesOf(sessionId).changing) return Promise.resolve()
  return new Promise((resolve) => waiters.set(sessionId, [...(waiters.get(sessionId) ?? []), resolve]))
}

export interface ModelChangeContext {
  client: CircusClient
  queryClient: QueryClient
  agent: AgentKind
}

/** The request, failing as `deadline_exceeded` once it takes longer than the timeout. */
function withTimeout<T>(request: Promise<T>): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    const timer = setTimeout(
      () => reject(new ApiError("deadline_exceeded", "The model change took too long.")),
      MODEL_CHANGE_TIMEOUT_MS,
    )
    request.then(resolve, reject).finally(() => clearTimeout(timer))
  })
}

function fail(ctx: ModelChangeContext, sessionId: string, error: unknown) {
  wanted.delete(sessionId)
  set(sessionId, { ...idle, error })
  // What the server has shows again, once read.
  invalidateSession(ctx.queryClient, sessionId)
}

/**
 * Sends what is wanted for the session, if the server (at `before`) doesn't
 * have it yet. `resent`: this request asks again for what the server
 * answered the previous one with other values.
 */
function send(ctx: ModelChangeContext, sessionId: string, before: ModelChoice, resent: boolean) {
  const next = wanted.get(sessionId)
  if (!next) return
  if (sameChoice(next, before)) {
    wanted.delete(sessionId)
    // The cached read before the answer: the view shows the choice until the read is newer.
    set(sessionId, { ...idle, choice: before, until: ctx.queryClient.getQueryData(queryKeys.session(sessionId)) })
    saveSelection({ agent: ctx.agent, ...before })
    return
  }
  const readSentAtMs = Date.now()
  const request = ctx.client.sessions.updateSession({
    sessionId,
    ...(next.model !== before.model ? { model: next.model } : {}),
    ...(next.effort !== before.effort ? { effort: next.effort } : {}),
  })
  withTimeout(request).then(
    (session) => {
      const answer: ModelChoice = { model: session.model, effort: session.effort }
      const until = ctx.queryClient.getQueryData(queryKeys.session(sessionId))
      ctx.queryClient.setQueryData<SessionDetails>(queryKeys.session(sessionId), { ...session, readSentAtMs })
      invalidateSession(ctx.queryClient, sessionId)
      if (!sameChoice(answer, next) && (resent || sameChoice(answer, before))) {
        fail(ctx, sessionId, new ModelChangeNotApplied())
        return
      }
      if (sameChoice(answer, wanted.get(sessionId) ?? answer)) {
        wanted.delete(sessionId)
        set(sessionId, { ...idle, choice: answer, until })
        saveSelection({ agent: ctx.agent, ...answer })
        return
      }
      // Asked again: what the server answered with instead (once), or a newer choice.
      send(ctx, sessionId, answer, !sameChoice(answer, next))
    },
    (error: unknown) => fail(ctx, sessionId, error),
  )
}

/**
 * Asks for the session's model or effort to change. `shown` is what the
 * view shows now: the session's values, or a change under way. A choice
 * made while a change is under way waits for it.
 */
export function chooseModel(
  ctx: ModelChangeContext,
  sessionId: string,
  shown: ModelChoice,
  change: Partial<ModelChoice>,
) {
  const base = wanted.get(sessionId) ?? shown
  const next = { ...base, ...change }
  if (sameChoice(next, base)) return
  const running = wanted.has(sessionId)
  wanted.set(sessionId, next)
  set(sessionId, { ...idle, choice: next, changing: true })
  if (!running) send(ctx, sessionId, shown, false)
}

/** The view showed the session's read past a confirmed change, or a failure: it is forgotten. */
export function settleModelChanges(sessionId: string, what: "confirmed" | "error") {
  const state = states.get(sessionId)
  if (!state || state.changing) return
  if (what === "confirmed" && state.choice) set(sessionId, { ...state, choice: null, until: undefined })
  if (what === "error" && state.error) set(sessionId, { ...state, error: null })
}

export function useModelChangesOf(sessionId: string): ModelChanges {
  return useSyncExternalStore(
    (listener) => {
      const own = listeners.get(sessionId) ?? new Set()
      listeners.set(sessionId, own)
      own.add(listener)
      return () => {
        own.delete(listener)
        if (own.size === 0) listeners.delete(sessionId)
      }
    },
    () => modelChangesOf(sessionId),
  )
}

/** Forgets every change; for tests. */
export function resetModelChanges() {
  states.clear()
  wanted.clear()
  for (const sessionId of [...waiters.keys()]) settle(sessionId)
}
