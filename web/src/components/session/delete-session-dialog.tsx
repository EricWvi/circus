import { useState } from "react"
import { useTranslation } from "react-i18next"

import { errorMessage, isPreconditionFailure } from "@/api/errors"
import type { SessionLedgerStatus } from "@/api/types"
import { Button } from "@/components/ui/button"
import {
  Dialog,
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
  /** It runs (a turn or a background task): deleting interrupts it first. */
  running: boolean
  /** The page's delete (`useSessionDelete`). */
  remove: SessionDelete
}

/**
 * Confirms deleting a session, in any state, then deletes it (and the page
 * goes to its project). A running one is said to be interrupted first. A session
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
  const { sessionId, ledger, running, remove: deleteSession } = target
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

  const error = deleteSession.error
  return (
    <Dialog open={open} onOpenChange={change}>
      <DialogContent
        showCloseButton={false}
        onCloseAutoFocus={onCloseAutoFocus}
        onEscapeKeyDown={(event) => pending && event.preventDefault()}
        onInteractOutside={(event) => pending && event.preventDefault()}
        data-ledger-warning={discard || undefined}
      >
        <DialogHeader>
          <DialogTitle>{t(`session.delete.${discard ? "ledgerTitle" : running ? "runningTitle" : "title"}`)}</DialogTitle>
          <DialogDescription>
            {t(`session.delete.${discard ? (running ? "ledgerRunningBody" : "ledgerBody") : running ? "runningBody" : "body"}`)}
          </DialogDescription>
        </DialogHeader>
        {error !== null && (
          <p role="alert" className="text-sm text-destructive">
            {errorMessage(error)}
          </p>
        )}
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
            onClick={confirm}
          >
            {pending && <Spinner aria-hidden />}
            {discard ? t("session.delete.discardAndDelete") : t("session.delete.confirm")}
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  )
}
