// What a main session's page does for its terminals: marks the session as
// on screen (the page's terminal channel opens the first time, and the
// terminal its panel shows is watched while it shows), keeps every terminal's
// font and colors with the user's settings and the theme, closes a
// terminal's tab (asking first while a program runs), and tells the new
// tab what keeps the session from a terminal.

import { useEffect, useMemo, useState, useSyncExternalStore, type ReactNode } from "react"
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
 * Around a session page's panel. `enabled`: a main session's page; an
 * agent's has no terminals, and this only renders its children.
 */
export function TerminalSession({
  sessionId,
  enabled,
  blocker,
  children,
}: {
  sessionId: string
  enabled: boolean
  blocker: TerminalSessionInfo["blocker"]
  children: ReactNode
}) {
  const { t } = useTranslation()
  const manager = useTerminalManager()
  const showNotice = useShowNotice()

  useEffect(() => {
    if (!enabled) return
    manager.showSession(sessionId)
    return () => manager.hideSession(sessionId)
  }, [manager, sessionId, enabled])

  // The font: the terminal's own, else the code font's; sizes scale with the interface.
  const { appearance } = useAppearance()
  const dark = useSyncExternalStore(subscribeDark, isDark)
  const family = appearance.terminalFontFamily ?? appearance.codeFontFamily
  const size = (appearance.terminalFontSize || appearance.codeFontSize) * TEXT_SCALE[appearance.interfaceSize]
  useEffect(() => {
    manager.setStyle({ fontFamily: codeFontStack(family), fontSize: size, dark })
  }, [manager, family, size, dark])

  useEffect(() => manager.setPageHandlers({ leave: focusTabOf, focusLost: focusAfterLoss }), [manager])

  // Closing: refused while a program runs, then asked.
  const [asking, setAsking] = useState<{ title: string; answer: (close: boolean) => void } | null>(null)
  useEffect(() => {
    const failed = () => showNotice({ content: () => ({ text: i18n.t("terminal.closeFailed") }) })
    const close = async (terminalId: string, title: string) => {
      try {
        await manager.close(terminalId, false)
        return true
      } catch (error) {
        if (!(isApiError(error, "failed_precondition") && error.reason === TERMINAL_REASONS.busy)) {
          failed()
          return false
        }
      }
      const confirmed = await new Promise<boolean>((resolve) => setAsking({ title, answer: resolve }))
      if (!confirmed) return false
      try {
        await manager.close(terminalId, true)
        return true
      } catch {
        failed()
        return false
      }
    }
    const takeCloser = manager.setCloser(close)
    const takeHandlers = setTerminalTabHandlers({ close, abandon: (request) => manager.abandon(request) })
    return () => {
      takeCloser()
      takeHandlers()
    }
  }, [manager, showNotice])

  const answer = (close: boolean) => {
    asking?.answer(close)
    setAsking(null)
  }

  const info = useMemo(() => ({ sessionId, blocker }), [sessionId, blocker])
  if (!enabled) return children
  return (
    <TerminalSessionContext.Provider value={info}>
      {children}
      <Dialog open={asking !== null} onOpenChange={(open) => !open && answer(false)}>
        <DialogContent showCloseButton={false} data-terminal-busy-dialog>
          <DialogHeader>
            <DialogTitle>{t("terminal.closeBusy.title", { name: asking?.title ?? "" })}</DialogTitle>
            <DialogDescription>{t("terminal.closeBusy.description")}</DialogDescription>
          </DialogHeader>
          <DialogFooter>
            <DialogClose asChild>
              <Button variant="outline">{t("common.cancel")}</Button>
            </DialogClose>
            <Button variant="destructive" onClick={() => answer(true)}>
              {t("terminal.closeBusy.confirm")}
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>
    </TerminalSessionContext.Provider>
  )
}
