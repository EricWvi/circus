import { useState, type ReactNode } from "react"
import { useTranslation } from "react-i18next"

import { errorMessage, isPreconditionFailure } from "@/api/errors"
import type { SessionLedgerStatus } from "@/api/types"
import { Button } from "@/components/ui/button"
import {
  Dialog,
  DialogBody,
  DialogClose,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from "@/components/ui/dialog"
import { Spinner } from "@/components/ui/spinner"
import type { SessionDelete } from "@/hooks/use-session-delete"
import { holdsUnmergedChanges } from "@/lib/session-ledger"

/** The precondition type of a delete refused for unmerged Ledger changes. */
export const LEDGER_CHANGES = "LEDGER_CHANGES"

/** The session a delete dialog is about, as its page knows it. */
export interface DeleteSessionTarget {
  sessionId: string
  /** The session's snapshot, for warning up front that deleting discards its changes. */
  ledger: SessionLedgerStatus | undefined
  /** It runs (a turn, a background task, or one of its agents): deleting interrupts it first. */
  running: boolean
  /**
   * How many agents it has, which are deleted with it; undefined where the
   * page doesn't know (the dialog then says it of agents it may have).
   */
  agents?: number
  /** The page's delete (`useSessionDelete`). */
  remove: SessionDelete
}

/**
 * Confirms deleting a session, in any state, then deletes it (and the page
 * goes to its project). A running one is said to be interrupted first, and
 * a main session's agents to be deleted with it. A session
 * with Ledger changes that aren't merged (as far as the page knows, or as
 * the server answers) asks again, saying they will be discarded;
 * confirming that deletes with the changes discarded.
 */
export function DeleteSessionDialog({
  open,
  onOpenChange,
  target,
  onCloseAutoFocus,
}: {
  open: boolean
  onOpenChange: (open: boolean) => void
  target: DeleteSessionTarget
  onCloseAutoFocus?: (event: Event) => void
}) {
  const { sessionId, ledger, running, agents, remove: deleteSession } = target
  const { t } = useTranslation()
  // The server refused for unmerged changes: they are discarded once confirmed.
  const [refused, setRefused] = useState(false)
  const discard = refused || holdsUnmergedChanges(ledger)

  const pending = deleteSession.isPending
  const change = (next: boolean) => {
    // A delete under way can't be called off: the dialog stays until it is answered.
    if (!next && pending) return
    if (!next) {
      setRefused(false)
      deleteSession.reset()
    }
    onOpenChange(next)
  }
  const confirm = () =>
    deleteSession.mutate(
      { sessionId, discardLedgerChanges: discard },
      {
        onSuccess: () => change(false),
        onError: (error) => {
          if (isPreconditionFailure(error, LEDGER_CHANGES)) {
            setRefused(true)
            deleteSession.reset()
          }
        },
      },
    )

  return (
    <DeleteConfirmDialog
      open={open}
      onOpenChange={change}
      onCloseAutoFocus={onCloseAutoFocus}
      pending={pending}
      ledgerWarning={discard}
      title={t(`session.delete.${discard ? "ledgerTitle" : running ? "runningTitle" : "title"}`)}
      body={
        <>
          <p>{t(`session.delete.${discard ? (running ? "ledgerRunningBody" : "ledgerBody") : running ? "runningBody" : "body"}`)}</p>
          {agents !== 0 && (
            <p data-delete-agents={agents ?? "unknown"}>
              {agents === undefined ? t("session.delete.agentsUnknown") : t("session.delete.agents", { count: agents })}
            </p>
          )}
        </>
      }
      error={deleteSession.error}
      confirmLabel={discard ? t("session.delete.discardAndDelete") : t("session.delete.confirm")}
      onConfirm={confirm}
    />
  )
}

/**
 * The confirmation a delete asks for: what goes, Cancel and a destructive
 * button. While the delete is under way it can't be called off, so the
 * dialog stays until it is answered; a failure shows in it.
 */
export function DeleteConfirmDialog({
  open,
  onOpenChange,
  onCloseAutoFocus,
  pending,
  ledgerWarning = false,
  title,
  body,
  error = null,
  confirmLabel,
  onConfirm,
  describeError = errorMessage,
}: {
  open: boolean
  onOpenChange: (open: boolean) => void
  onCloseAutoFocus?: (event: Event) => void
  pending: boolean
  /** It warns that Ledger changes are discarded. */
  ledgerWarning?: boolean
  title: string
  /** What goes: a line of text, or its paragraphs as `<p>`s. */
  body: ReactNode
  error?: unknown
  confirmLabel: string
  onConfirm: () => void
  /** What a failure says; chosen by its code by default. */
  describeError?: (error: unknown) => string
}) {
  const { t } = useTranslation()
  return (
    <Dialog open={open} onOpenChange={(next) => (next || !pending) && onOpenChange(next)}>
      <DialogContent
        showCloseButton={false}
        onCloseAutoFocus={onCloseAutoFocus}
        onEscapeKeyDown={(event) => pending && event.preventDefault()}
        onInteractOutside={(event) => pending && event.preventDefault()}
        data-ledger-warning={ledgerWarning || undefined}
      >
        <DialogHeader>
          <DialogTitle>{title}</DialogTitle>
          <DialogDescription>{body}</DialogDescription>
        </DialogHeader>
        <DialogBody>
          {error !== null && error !== undefined && (
            <p role="alert" className="text-sm text-destructive">
              {describeError(error)}
            </p>
          )}
        </DialogBody>
        <DialogFooter>
          <DialogClose asChild>
            <Button variant="outline" disabled={pending}>
              {t("common.cancel")}
            </Button>
          </DialogClose>
          <Button
            variant="destructive"
            // A unary call: it needs no stream, and a failure shows here.
            disabled={pending}
            onClick={onConfirm}
          >
            {pending && <Spinner aria-hidden />}
            {confirmLabel}
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  )
}
