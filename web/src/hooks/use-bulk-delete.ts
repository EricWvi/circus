import { useQueryClient } from "@tanstack/react-query"
import { useState } from "react"

import { useClient } from "@/api/context"
import { isApiError, isPreconditionFailure } from "@/api/errors"
import { forgetDeletedSessions } from "@/api/hooks"
import type { SessionSummary } from "@/api/types"
import { useShowNotice } from "@/components/notice-context"
import { LEDGER_CHANGES } from "@/components/session/delete-session-dialog"
import { i18n } from "@/i18n/i18n"

import { useLeaveDeletedSession } from "./use-session-delete"

/** How many sessions a bulk delete deletes at a time. */
export const BULK_DELETE_CONCURRENCY = 4

/** Runs `run` for each item, at most `limit` at a time, until all have settled. */
export async function forEachLimited<T>(items: readonly T[], limit: number, run: (item: T) => Promise<void>) {
  let next = 0
  const worker = async () => {
    while (next < items.length) await run(items[next++]!)
  }
  await Promise.all(Array.from({ length: Math.min(limit, items.length) }, worker))
}

/**
 * A session counts as running for a bulk delete as for a single one: the
 * server runs its turn. A list doesn't know of background tasks, and a
 * queued session only waits, so there is nothing to interrupt.
 */
export const runsNow = (s: Pick<SessionSummary, "serverState">) => s.serverState === "running"

export type BulkDeleteStep =
  | { kind: "idle" }
  /** Asking to delete these. */
  | { kind: "confirm"; sessions: SessionSummary[]; pending: boolean }
  /** These were refused for Ledger changes: asking to discard them. */
  | { kind: "ledger"; sessionIds: string[]; pending: boolean }

/**
 * Deletes several sessions of a project: one confirmation, then one
 * DeleteSession call per session, `BULK_DELETE_CONCURRENCY` at a time (one
 * already gone counts as deleted). Those refused for Ledger changes are
 * asked about once all calls have ended, and deleted with the changes
 * discarded if the user agrees. Any other failure ends in one notice.
 * `onDeleted` gets the sessions that went, at the end; the others are left
 * as they were. The page of a deleted session, when it shows, goes to the
 * project.
 */
export function useBulkDelete(projectId: string, { onDeleted }: { onDeleted: (sessionIds: string[]) => void }) {
  const client = useClient()
  const queryClient = useQueryClient()
  const showNotice = useShowNotice()
  const leave = useLeaveDeletedSession(projectId)
  const [step, setStep] = useState<BulkDeleteStep>({ kind: "idle" })
  // What the first round left for the second: deleted and failed sessions.
  const [carried, setCarried] = useState<{ deleted: string[]; failed: string[] }>({ deleted: [], failed: [] })

  const run = async (sessionIds: readonly string[], discardLedgerChanges: boolean) => {
    const deleted: string[] = []
    const refused: string[] = []
    const failed: string[] = []
    await forEachLimited(sessionIds, BULK_DELETE_CONCURRENCY, async (sessionId) => {
      try {
        await client.sessions.deleteSession({ sessionId, discardLedgerChanges })
        deleted.push(sessionId)
      } catch (error) {
        if (isApiError(error, "not_found")) deleted.push(sessionId)
        else if (isPreconditionFailure(error, LEDGER_CHANGES) && !discardLedgerChanges) refused.push(sessionId)
        else failed.push(sessionId)
      }
    })
    forgetDeletedSessions(queryClient, deleted)
    for (const sessionId of deleted) leave(sessionId)
    return { deleted, refused, failed }
  }

  const finish = (deleted: string[], failed: string[]) => {
    setStep({ kind: "idle" })
    setCarried({ deleted: [], failed: [] })
    if (failed.length > 0) {
      showNotice({
        content: () => ({ title: i18n.t("sessionList.notDeleted", { count: failed.length }), lines: [] }),
        failure: true,
      })
    }
    onDeleted(deleted)
  }

  return {
    step,
    /** Asks to delete `sessions`. */
    request: (sessions: SessionSummary[]) => {
      if (sessions.length > 0) setStep({ kind: "confirm", sessions, pending: false })
    },
    /** Deletes what the open dialog is about. */
    confirm: async () => {
      if (step.kind === "confirm" && !step.pending) {
        setStep({ ...step, pending: true })
        const { deleted, refused, failed } = await run(
          step.sessions.map((s) => s.sessionId),
          false,
        )
        if (refused.length === 0) return finish(deleted, failed)
        setCarried({ deleted, failed })
        setStep({ kind: "ledger", sessionIds: refused, pending: false })
      } else if (step.kind === "ledger" && !step.pending) {
        setStep({ ...step, pending: true })
        const { deleted, failed } = await run(step.sessionIds, true)
        finish([...carried.deleted, ...deleted], [...carried.failed, ...failed])
      }
    },
    /** Closes the open dialog: those refused for Ledger changes stay. */
    cancel: () => {
      if (step.kind === "confirm" && !step.pending) setStep({ kind: "idle" })
      else if (step.kind === "ledger" && !step.pending) finish(carried.deleted, carried.failed)
    },
  }
}
