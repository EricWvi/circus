// A terminal's tab: its icon in the tab row (with the focus mark while the
// terminal has focus, which shows on the tab rather than as a ring around
// the terminal) and what it shows: the terminal's xterm instance, which the
// manager owns and this only attaches; the search box floating at its top
// right; and, while it can't be reached, one line floating at its bottom
// over what it showed, dimmed.

import { ChevronDownIcon, ChevronUpIcon, SquareTerminalIcon, XIcon } from "lucide-react"
import { useEffect, useLayoutEffect, useRef, useState } from "react"
import { useTranslation } from "react-i18next"

import { Button } from "@/components/ui/button"
import { Input } from "@/components/ui/input"
import { TERMINAL_PADDING } from "@/lib/terminal-size"
import { cn } from "@/lib/utils"
import { useTerminalManager, useTerminals } from "@/state/use-terminals"

import { terminalTitle, type TerminalTab } from "./terminal-context"

export function TerminalTabIcon({ tab }: { tab: TerminalTab }) {
  const focused = useTerminals().focused === tab.terminal.terminalId
  return (
    <>
      <SquareTerminalIcon className="size-4 shrink-0" aria-hidden />
      {/* The terminal has focus: the tab shows it (the tab row's tabs are `relative`). */}
      {focused && (
        <span aria-hidden data-terminal-focus className="pointer-events-none absolute inset-0 rounded-md ring-2 ring-ring/50 ring-inset" />
      )}
    </>
  )
}

export function TerminalTabContent({ tab, visible }: { tab: TerminalTab; visible: boolean }) {
  const { t } = useTranslation()
  const manager = useTerminalManager()
  const snapshot = useTerminals()
  const { terminal } = tab
  const id = terminal.terminalId
  const host = useRef<HTMLDivElement>(null)

  // The instance shows here while this is mounted; the manager keeps it after.
  useLayoutEffect(() => {
    const element = host.current
    if (!element) return
    manager.attach(id, element)
    return () => manager.detach(id, element)
  }, [manager, id])

  // Shown (its tab selected in the shown panel), it may be watched: the
  // manager subscribes it while its session is on screen and the page is
  // visible, and unsubscribes it as soon as it isn't.
  useEffect(() => {
    manager.setShown(id, visible)
  }, [manager, id, visible])
  useEffect(() => () => manager.setShown(id, false), [manager, id])

  // It fits its element whenever the element's size changes: the panel
  // resized or maximized, the window, the tab selected (from no size).
  useEffect(() => {
    const element = host.current
    if (!element) return
    const observer = new ResizeObserver(() => manager.refit(id))
    observer.observe(element)
    return () => observer.disconnect()
  }, [manager, id])

  // The channel's loss only once it has lasted a moment (a routine reconnect shows nothing).
  const channelDown = snapshot.channelNotice
  const unreachable = channelDown || !terminal.reachable
  const searching = snapshot.searching.has(id)
  const viewFailed = snapshot.viewFailed.has(id)

  return (
    <div
      className="relative h-full min-h-0 bg-background"
      role="group"
      aria-label={t("terminal.region", { name: terminalTitle(terminal, t("tabPanel.terminal")) })}
      data-terminal={id}
    >
      <div
        ref={host}
        tabIndex={-1}
        // The panel focuses this when the tab is selected: the terminal takes it.
        data-tab-autofocus
        data-terminal-host={id}
        className={cn("h-full min-h-0 outline-none transition-opacity", unreachable && "opacity-50")}
        style={{
          paddingTop: TERMINAL_PADDING.top,
          paddingRight: TERMINAL_PADDING.right,
          paddingBottom: TERMINAL_PADDING.bottom,
          paddingLeft: TERMINAL_PADDING.left,
        }}
        onFocus={(event) => {
          if (event.target === event.currentTarget) manager.focus(id)
        }}
      />
      {searching && <TerminalSearch terminalId={id} />}
      {/* xterm's code didn't load (an old page after a release): say so, with a retry. */}
      {viewFailed && (
        <div role="alert" className="absolute inset-0 flex flex-col items-center justify-center gap-3 p-6 text-center" data-terminal-view-failed>
          <p className="text-sm text-muted-foreground">{t("terminal.viewFailed")}</p>
          <Button variant="outline" size="sm" onClick={() => manager.retryView(id)}>
            {t("terminal.retry")}
          </Button>
        </div>
      )}
      {/* Over what it shows, so nothing moves as it comes and goes. */}
      {unreachable && (
        <div className="pointer-events-none absolute inset-x-0 bottom-3 flex justify-center px-4" role="status" data-terminal-unreachable>
          <p className="max-w-full rounded-md border bg-background/95 px-3 py-1.5 text-center text-xs text-muted-foreground shadow-sm">
            {channelDown ? t("terminal.reconnecting") : t("terminal.offline")}
          </p>
        </div>
      )}
    </div>
  )
}

/**
 * Finds text in the terminal's screen and scrollback, floating at its top
 * right (it takes no room): Enter and Shift+Enter (and its buttons) go to
 * the next and the previous match; Escape closes it and gives focus back to
 * the terminal.
 */
function TerminalSearch({ terminalId }: { terminalId: string }) {
  const { t } = useTranslation()
  const manager = useTerminalManager()
  const [term, setTerm] = useState("")
  const [missing, setMissing] = useState(false)
  const input = useRef<HTMLInputElement>(null)

  useEffect(() => {
    input.current?.focus()
    input.current?.select()
  }, [])

  const find = (direction: "next" | "previous", value = term) => {
    const found = manager.find(terminalId, value, direction)
    setMissing(value !== "" && !found)
  }
  const close = () => manager.closeSearch(terminalId)

  return (
    <div
      role="search"
      aria-label={t("terminal.search.label")}
      className="absolute top-2 right-5 z-10 flex items-center gap-0.5 rounded-lg border bg-popover p-1 text-popover-foreground shadow-md"
      data-terminal-search
    >
      <Input
        ref={input}
        value={term}
        placeholder={t("terminal.search.placeholder")}
        aria-label={t("terminal.search.label")}
        aria-invalid={missing || undefined}
        spellCheck={false}
        autoComplete="off"
        className="h-7 w-44 text-sm"
        onChange={(event) => {
          setTerm(event.target.value)
          find("next", event.target.value)
        }}
        onKeyDown={(event) => {
          if (event.key === "Escape") {
            event.preventDefault()
            event.stopPropagation()
            close()
          } else if (event.key === "Enter") {
            event.preventDefault()
            find(event.shiftKey ? "previous" : "next")
          }
        }}
      />
      <Button
        variant="ghost"
        size="icon-sm"
        aria-label={t("terminal.search.previous")}
        title={t("terminal.search.previous")}
        onClick={() => find("previous")}
      >
        <ChevronUpIcon />
      </Button>
      <Button variant="ghost" size="icon-sm" aria-label={t("terminal.search.next")} title={t("terminal.search.next")} onClick={() => find("next")}>
        <ChevronDownIcon />
      </Button>
      <Button variant="ghost" size="icon-sm" aria-label={t("terminal.search.close")} title={t("terminal.search.close")} onClick={close}>
        <XIcon />
      </Button>
    </div>
  )
}
