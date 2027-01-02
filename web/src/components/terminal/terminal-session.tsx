// What a main session's page does for its terminals: marks the session as
// on screen (the page's terminal channel opens the first time, and the
// terminal its panel shows is watched while it shows), keeps every terminal's
// font and colors with the user's settings and the theme, closes a
// terminal's tab (asking first while a program runs), and tells the new
// tab what keeps the session from a terminal.

import { useEffect, useMemo, useRef, useState, useSyncExternalStore, type ReactNode } from "react"
import { useTranslation } from "react-i18next"

import { isApiError } from "@/api/errors"
import { TERMINAL_REASONS } from "@/api/terminals"
import { useShowNotice } from "@/components/notice-context"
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
import { i18n } from "@/i18n/i18n"
import { startKeyboardNavigation } from "@/lib/input-modality"
import { TEXT_SCALE } from "@/settings/appearance"
import { useAppearance } from "@/settings/appearance-store"
import { codeFontStack } from "@/settings/code-font"
import { setTerminalTabHandlers } from "@/state/terminal-close"
import { useTerminalManager } from "@/state/use-terminals"

import { TerminalSessionContext, type TerminalSessionInfo } from "./terminal-context"

/**
 * The one question before closing several tabs: about the terminals that
 * run a program (`busy`) and those that couldn't be checked (`unknown`, their
 * device offline), as title, description and the confirming button.
 */
function manyQuestion(busy: number, unknown: number): [string, string, string] {
  const title = busy > 0 ? i18n.t("terminal.closeBusyMany.title", { count: busy }) : i18n.t("terminal.closeBusyMany.unknownTitle", { count: unknown })
  const unchecked = unknown > 0 ? i18n.t("terminal.closeBusyMany.unknown", { count: unknown }) : ""
  const description =
    busy === 0
      ? unchecked
      : unknown === 0
        ? i18n.t("terminal.closeBusyMany.description", { count: busy })
        : i18n.t("terminal.closeBusyMany.description", { count: busy }) + i18n.t("common.detailAfterSentence", { detail: unchecked })
  return [title, description, i18n.t("terminal.closeBusyMany.confirm")]
}

/** Whether the page shows the dark theme (the root's `dark` class). */
function subscribeDark(listener: () => void) {
  const observer = new MutationObserver(listener)
  observer.observe(document.documentElement, { attributes: true, attributeFilter: ["class"] })
  return () => observer.disconnect()
}
const isDark = () => document.documentElement.classList.contains("dark")

/** Where focus goes when the terminal that had it is gone: the selected tab, else the panel's toggle. */
function focusAfterLoss() {
  requestAnimationFrame(() => {
    const active = document.activeElement
    if (active && active !== document.body) return
    const target =
      document.querySelector<HTMLElement>("[data-tab-panel] [role=tab][aria-selected=true]") ??
      document.querySelector<HTMLElement>("[data-tab-panel-toggle]")
    target?.focus({ preventScroll: true })
  })
}

/**
 * Leaves a terminal for its tab in the row (Ctrl+Shift+`). The shortcut
 * stands for Tab, which belongs to the program: it starts keyboard
 * navigation, so the tab shows its ring.
 */
function focusTabOf(terminalId: string) {
  const host = document.querySelector(`[data-terminal-host="${CSS.escape(terminalId)}"]`)
  const tabId = host?.closest("[role=tabpanel]")?.getAttribute("aria-labelledby")
  const tab = tabId ? document.getElementById(tabId) : null
  if (!tab) return
  startKeyboardNavigation()
  tab.focus({ preventScroll: true })
}

/**
 * Around a session page's panel. `sessionId` null: the new session page
 * before it has a draft, which has no terminals (and tells none).
 */
export function TerminalSession({
  sessionId,
  blocker,
  children,
}: {
  sessionId: string | null
  blocker: TerminalSessionInfo["blocker"]
  children: ReactNode
}) {
  const { t } = useTranslation()
  const manager = useTerminalManager()
  const showNotice = useShowNotice()

  useEffect(() => {
    if (sessionId === null) return
    manager.showSession(sessionId)
    return () => manager.hideSession(sessionId)
  }, [manager, sessionId])

  // The font: the terminal's own, else the code font's; sizes scale with the interface.
  const { appearance } = useAppearance()
  const dark = useSyncExternalStore(subscribeDark, isDark)
  const family = appearance.terminalFontFamily ?? appearance.codeFontFamily
  const size = (appearance.terminalFontSize || appearance.codeFontSize) * TEXT_SCALE[appearance.interfaceSize]
  useEffect(() => {
    manager.setStyle({ fontFamily: codeFontStack(family), fontSize: size, dark })
  }, [manager, family, size, dark])

  useEffect(() => manager.setPageHandlers({ leave: focusTabOf, focusLost: focusAfterLoss }), [manager])

  // Closing: refused while a program runs, then asked; several closed
  // together, asked once for all of those that run one.
  const returnFocus = useRef<HTMLElement | null>(null)
  // What the dialog asks stays while it fades out.
  const [asking, setAsking] = useState<{
    open: boolean
    title: string
    description: string
    confirm: string
    answer: (close: boolean) => void
  } | null>(null)
  useEffect(() => {
    const failed = () => showNotice({ content: () => ({ text: i18n.t("terminal.closeFailed") }) })
    const ask = (title: string, description: string, confirm: string) => {
      // Where focus goes back on Cancel: the dialog has no trigger of its own to go back to.
      returnFocus.current = document.activeElement instanceof HTMLElement ? document.activeElement : null
      return new Promise<boolean>((resolve) => setAsking({ open: true, title, description, confirm, answer: resolve }))
    }
    /** Closes it unless a program runs: "closed", "busy" or "failed". */
    const tryClose = async (terminalId: string) => {
      try {
        await manager.close(terminalId, false)
        return "closed" as const
      } catch (error) {
        return isApiError(error, "failed_precondition") && error.reason === TERMINAL_REASONS.busy ? ("busy" as const) : ("failed" as const)
      }
    }
    const forceClose = (terminalId: string) =>
      manager.close(terminalId, true).then(
        () => true,
        () => false,
      )
    const close = async (terminalId: string, title: string) => {
      const outcome = await tryClose(terminalId)
      if (outcome === "failed") failed()
      if (outcome !== "busy") return outcome === "closed"
      return confirmBusy(terminalId, title)
    }
    /** A terminal refused as busy: asks, and closes it with `force` once confirmed. */
    const confirmBusy = async (terminalId: string, title: string) => {
      const confirmed = await ask(
        i18n.t("terminal.closeBusy.title", { name: title }),
        i18n.t("terminal.closeBusy.description"),
        i18n.t("terminal.closeBusy.confirm"),
      )
      if (!confirmed) return false
      if (await forceClose(terminalId)) return true
      failed()
      return false
    }
    // Several closed together: the server says first which run a program
    // and which it couldn't check (their device offline), closing none; those
    // are asked about once, and canceling closes nothing. Confirmed, they
    // close with `force` and the others as asked; one that started a program
    // since the check is asked about on its own, as its close button does.
    const closeMany = async (terminals: readonly { terminalId: string; title: string }[]) => {
      const ids = terminals.map((terminal) => terminal.terminalId)
      let check
      try {
        if (sessionId === null) throw new Error("no session")
        check = await manager.checkBusy(sessionId, ids)
      } catch {
        showNotice({ content: () => ({ text: i18n.t("terminal.checkFailed") }) })
        return { closed: [], proceed: false }
      }
      const asked = new Set([...check.busy, ...check.unknown])
      if (asked.size > 0 && !(await ask(...manyQuestion(check.busy.length, check.unknown.length)))) return { closed: [], proceed: false }
      const outcomes = await Promise.all(
        terminals.map(({ terminalId }) =>
          asked.has(terminalId) ? forceClose(terminalId).then((done) => (done ? ("closed" as const) : ("failed" as const))) : tryClose(terminalId),
        ),
      )
      if (outcomes.includes("failed")) failed()
      const closed = ids.filter((_, i) => outcomes[i] === "closed")
      for (const [i, { terminalId, title }] of terminals.entries()) {
        if (outcomes[i] !== "busy") continue
        if (await confirmBusy(terminalId, title)) closed.push(terminalId)
      }
      return { closed, proceed: true }
    }
    const takeCloser = manager.setCloser(close)
    const takeHandlers = setTerminalTabHandlers({ close, closeMany, abandon: (request) => manager.abandon(request) })
    return () => {
      takeCloser()
      takeHandlers()
    }
  }, [manager, showNotice, sessionId])

  const answer = (close: boolean) => {
    if (!asking?.open) return
    asking.answer(close)
    setAsking({ ...asking, open: false })
  }

  const info = useMemo(() => (sessionId === null ? null : { sessionId, blocker }), [sessionId, blocker])
  return (
    <TerminalSessionContext.Provider value={info}>
      {children}
      <Dialog open={asking?.open ?? false} onOpenChange={(open) => !open && answer(false)}>
        <DialogContent
          showCloseButton={false}
          // Focus that closing the tabs moved on (to the tab selected next) stays;
          // otherwise it goes back to where it was when the dialog asked.
          onCloseAutoFocus={(event) => {
            event.preventDefault()
            const active = document.activeElement
            if (active && active !== document.body && active.isConnected && !active.closest("[data-terminal-busy-dialog]")) return
            if (returnFocus.current?.isConnected) returnFocus.current.focus({ preventScroll: true })
          }}
          data-terminal-busy-dialog
        >
          <DialogHeader>
            <DialogTitle>{asking?.title}</DialogTitle>
            <DialogDescription>{asking?.description}</DialogDescription>
          </DialogHeader>
          <DialogFooter>
            <DialogClose asChild>
              <Button variant="outline">{t("common.cancel")}</Button>
            </DialogClose>
            <Button variant="destructive" onClick={() => answer(true)}>
              {asking?.confirm}
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>
    </TerminalSessionContext.Provider>
  )
}
