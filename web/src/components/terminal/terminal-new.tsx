// A new tab's way to a terminal: the "Terminal" card (disabled when the
// session can't have one; the line under the cards in `tab-contents.tsx`
// says why), and
// the tab while its terminal starts: a quiet "Starting" the size of the
// terminal, or why it didn't start with a way to try again.

import { SquareTerminalIcon } from "lucide-react"
import { useEffect, useRef, type MouseEvent } from "react"
import { useTranslation } from "react-i18next"

import { Button } from "@/components/ui/button"
import { startFailureText } from "@/lib/terminal-availability"
import { cn } from "@/lib/utils"
import { randomUuid } from "@/lib/uuid"
import { useTerminalManager, useTerminals } from "@/state/use-terminals"

import { BLOCKED_LINE_ID } from "@/components/library/tab-panel-context"
import { useNewSessionGate } from "@/components/session/new-session-gate"

import { sizeIn, useStartTerminal } from "./start-terminal"
import { useTerminalBlocker } from "./terminal-blocker"
import { useTerminalSession } from "./terminal-context"

/**
 * The new tab's "Terminal" card: starts a terminal in the session, and the
 * tab becomes it. On the new session page (`NewSessionGate`) it only names
 * the request: the tab it opens starts the terminal once the draft is there.
 */
export function TerminalCard({ className, onChoose }: { className: string; onChoose: (request: string) => void }) {
  const { t } = useTranslation()
  const startTerminal = useStartTerminal()
  const blocker = useTerminalBlocker()
  const gate = useNewSessionGate()
  const enabled = gate
    ? !gate.blocker && (startTerminal === null ? !gate.offline : blocker === null)
    : startTerminal !== null && blocker === null
  const choose = (event: MouseEvent<HTMLButtonElement>) => {
    if (gate) onChoose(`term-${randomUuid()}`)
    else if (startTerminal) onChoose(startTerminal(event.currentTarget))
  }
  return (
    <button
      type="button"
      disabled={!enabled}
      aria-describedby={enabled ? undefined : BLOCKED_LINE_ID}
      className={cn(className, enabled ? "cursor-pointer hover:bg-muted" : "cursor-not-allowed text-muted-foreground opacity-60")}
      onClick={choose}
      data-terminal-card
    >
      <SquareTerminalIcon className={cn("size-4", enabled && "text-muted-foreground")} aria-hidden />
      <span className="truncate">{t("tabPanel.terminal")}</span>
    </button>
  )
}

/**
 * A new tab waiting for its terminal (`request`, in `directory` when it
 * was asked for one): "Starting" while it is created, why it didn't start
 * (with "Try again") when it failed. After a reload the request is made
 * again, which finds the terminal the first one made. Once the terminal
 * is there the panel turns this tab into it.
 */
export function TerminalStarting({ request, directory }: { request: string; directory?: string }) {
  const { t } = useTranslation()
  const manager = useTerminalManager()
  const session = useTerminalSession()
  const snapshot = useTerminals()
  const creation = snapshot.creations.get(request)
  const box = useRef<HTMLDivElement>(null)
  const sessionId = session?.sessionId ?? null
  const done = creation?.status === "done" ? creation.terminalId : null
  // Created, but gone before its tab took its place (its shell exited at once).
  const ended = done !== null && snapshot.channel === "open" && manager.terminal(done) === null

  const start = () => {
    if (sessionId !== null) manager.create(sessionId, request, sizeIn(box.current, manager.currentStyle), directory)
  }
  const missing = creation === undefined
  useEffect(() => {
    if (missing && sessionId !== null) manager.create(sessionId, request, sizeIn(box.current, manager.currentStyle), directory)
  }, [missing, sessionId, manager, request, directory])

  const failed = creation?.status === "failed" || ended
  return (
    <div ref={box} className="flex h-full min-h-0 flex-col items-center justify-center gap-3 p-6 text-center" data-terminal-starting={failed ? "failed" : "pending"}>
      <SquareTerminalIcon className="size-5 text-muted-foreground" aria-hidden />
      {failed ? (
        <div role="alert" className="flex max-w-md flex-col items-center gap-3">
          <p className="text-sm font-medium">{t("terminal.startFailed")}</p>
          <p className="text-sm break-words whitespace-pre-wrap text-muted-foreground">
            {creation?.status === "failed" ? startFailureText(creation.error) : t("terminal.endedAtStart")}
          </p>
          <Button variant="outline" size="sm" onClick={start} disabled={sessionId === null}>
            {t("terminal.retry")}
          </Button>
        </div>
      ) : (
        <p className="text-sm text-muted-foreground" role="status">
          {t("terminal.starting")}
        </p>
      )}
    </div>
  )
}
