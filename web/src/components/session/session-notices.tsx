import { LockIcon, PlusIcon, TriangleAlertIcon, UnplugIcon } from "lucide-react"
import { useRef, useState } from "react"
import { useTranslation } from "react-i18next"

import { DisabledReason } from "@/components/disabled-reason"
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
import { useOverlayFocus } from "@/hooks/use-overlay-focus"
import { useSeconds } from "@/hooks/use-seconds"
import { serverClockKnown, serverNow, useServerClock } from "@/lib/server-clock"
import { workerDisconnectedText } from "@/lib/worker-link"

import { DeleteSessionDialog, type DeleteSessionTarget } from "./delete-session-dialog"

/**
 * Takes the composer's place in a read-only session: its history is full,
 * so it can't go on; a new session in the same place can.
 */
export function ReadOnlyNotice({ onNewSession }: { onNewSession: () => void }) {
  const { t } = useTranslation()
  return (
    <div
      data-read-only
      className="flex flex-wrap items-center justify-between gap-x-3 gap-y-2 rounded-md border px-3 py-2 text-sm text-muted-foreground"
    >
      <p className="flex min-w-0 items-center gap-2">
        <LockIcon className="size-3.5 shrink-0" aria-hidden />
        <span className="text-pretty select-text">{t("session.readOnly.notice")}</span>
      </p>
      <Button variant="outline" size="sm" className="ml-auto" onClick={onNewSession}>
        <PlusIcon aria-hidden />
        {t("session.readOnly.newSession")}
      </Button>
    </div>
  )
}

/** Takes the composer's place once the session was deleted. */
export function GoneNotice() {
  const { t } = useTranslation()
  return <p className="py-3 text-center text-sm text-muted-foreground select-text">{t("session.gone")}</p>
}

/**
 * A broken session: part of its history couldn't be saved. The user can
 * wait for the worker to repair it, continue without the missing part
 * (after confirming), or delete the session (the session menu's dialog).
 */
export function BrokenCard({
  disabledReason,
  deleteTarget,
  onContinueWithout,
  onContinued,
}: {
  /** Why the actions can't be used right now; null when they can. */
  disabledReason: string | null
  deleteTarget: DeleteSessionTarget
  onContinueWithout: () => void
  /** Where focus goes once the dialog closed after continuing (the card is gone then). */
  onContinued: () => void
}) {
  const { t } = useTranslation()
  const [open, setOpen] = useState(false)
  const continued = useRef(false)
  const { triggerRef, onOpenChange, onCloseAutoFocus } = useOverlayFocus<HTMLButtonElement>()
  const change = (next: boolean) => {
    onOpenChange(next)
    setOpen(next)
  }
  const [deleting, setDeleting] = useState(false)
  const {
    triggerRef: deleteTrigger,
    onOpenChange: deleteFocusChange,
    onCloseAutoFocus: deleteCloseFocus,
  } = useOverlayFocus<HTMLButtonElement>()
  const changeDeleting = (next: boolean) => {
    deleteFocusChange(next)
    setDeleting(next)
  }
  const disabled = disabledReason !== null

  return (
    <section className="flex flex-col gap-3 border border-destructive/40 p-3 text-sm">
      <div className="flex gap-2">
        <TriangleAlertIcon className="mt-0.5 size-4 shrink-0 text-destructive" aria-hidden />
        <div className="flex flex-col gap-1">
          <h2 className="font-medium text-destructive">{t("session.broken.title")}</h2>
          <p className="text-pretty text-muted-foreground select-text">{t("session.broken.body")}</p>
        </div>
      </div>
      <div className="flex flex-wrap justify-end gap-2">
        <DisabledReason reason={disabledReason}>
          <Button
            ref={deleteTrigger}
            variant="outline"
            size="sm"
            className="border-destructive/40 text-destructive hover:bg-destructive/10 hover:text-destructive dark:border-destructive/40 dark:hover:bg-destructive/15"
            disabled={disabled}
            onClick={() => changeDeleting(true)}
          >
            {t("session.broken.deleteSession")}
          </Button>
        </DisabledReason>
        <DisabledReason reason={disabledReason}>
          <Button ref={triggerRef} size="sm" disabled={disabled} onClick={() => change(true)}>
            {t("session.broken.continueWithout")}
          </Button>
        </DisabledReason>
      </div>
      <Dialog open={open} onOpenChange={change}>
        <DialogContent
          showCloseButton={false}
          onCloseAutoFocus={(event) => {
            if (!continued.current) return onCloseAutoFocus(event)
            event.preventDefault()
            onContinued()
          }}
        >
          <DialogHeader>
            <DialogTitle>{t("session.broken.confirmTitle")}</DialogTitle>
            <DialogDescription>{t("session.broken.confirmBody")}</DialogDescription>
          </DialogHeader>
          <DialogFooter>
            <DialogClose asChild>
              <Button variant="outline">{t("common.cancel")}</Button>
            </DialogClose>
            <Button
              disabled={disabled}
              onClick={() => {
                continued.current = true
                change(false)
                onContinueWithout()
              }}
            >
              {t("session.broken.confirm")}
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>
      <DeleteSessionDialog
        open={deleting}
        onOpenChange={changeDeleting}
        target={deleteTarget}
        onCloseAutoFocus={deleteCloseFocus}
      />
    </section>
  )
}

/**
 * The worker holding the session lost its connection to the server. Its
 * lease lasts 40 to 60 seconds more, so it can come back and carry on;
 * with a turn running, the turn is interrupted if it doesn't. The time is
 * the server's (`serverNow`); until a response has told its clock, the
 * notice says no time rather than one this browser's clock may get wrong.
 */
export function WorkerDisconnectedNotice({
  disconnectedAtUnixMs,
  turnRunning,
}: {
  disconnectedAtUnixMs: number
  turnRunning: boolean
}) {
  // Subscribes the notice to language changes.
  useTranslation()
  // Re-renders every 15 seconds, and when the server's clock becomes known
  // or moves; each render reads the clock as it is then.
  useServerClock()
  useSeconds(true, serverNow, 15_000)
  const now = serverClockKnown() ? serverNow() : null
  return (
    <div role="status" data-worker-disconnected className="flex gap-2 border px-3 py-2 text-sm text-muted-foreground">
      <UnplugIcon className="mt-0.5 size-4 shrink-0" aria-hidden />
      <p className="text-pretty select-text">{workerDisconnectedText(disconnectedAtUnixMs, turnRunning, now)}</p>
    </div>
  )
}
