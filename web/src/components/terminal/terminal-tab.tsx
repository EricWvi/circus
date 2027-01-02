// A terminal's tab: its icon in the tab row (with the focus mark while the
// terminal has focus, which shows on the tab rather than as a ring around
// the terminal) and what it shows: the terminal's xterm instance, which the
// manager owns and this only attaches; the search box floating at its top
// right; and, while it can't be reached, one line floating at its bottom
// over what it showed, dimmed.

import { SquareTerminalIcon } from "lucide-react"
import { useEffect, useLayoutEffect, useRef, useState } from "react"
import { useTranslation } from "react-i18next"

import { useFileOpener } from "@/components/files/open-file"
import { FindBox, type FindDirection } from "@/components/find-box"
import { Button } from "@/components/ui/button"
import { TERMINAL_PADDING } from "@/lib/terminal-size"
import { cn } from "@/lib/utils"
import { useTerminalManager, useTerminals } from "@/state/use-terminals"

import { terminalTitle, type TerminalTab } from "./terminal-context"

/** No mark on the tab while the terminal has focus: its cursor (a block, an outline without focus) says so. */
export function TerminalTabIcon(_props: { tab: TerminalTab }) {
  return <SquareTerminalIcon className="size-4 shrink-0" aria-hidden />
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

  // A file's path ⌘/Ctrl+clicked in its output opens in the session's tab
  // panel, relative to the session's working directory.
  const opener = useFileOpener()
  const latestOpener = useRef(opener)
  useEffect(() => {
    latestOpener.current = opener
  })
  useEffect(
    () =>
      manager.setPathOpener(id, (path, line) => {
        const tabPath = latestOpener.current?.tabPath(path)
        if (tabPath) latestOpener.current?.open(tabPath, line)
      }),
    [manager, id],
  )

  // Shown (its tab selected in the shown panel), it may be watched: the
  // manager subscribes it while its session is on screen and the page is
  // visible, and unsubscribes it as soon as it isn't.
  useEffect(() => {
    manager.setShown(id, visible)
  }, [manager, id, visible])
  useEffect(() => () => manager.setShown(id, false), [manager, id])

  // It fits its element whenever the element's size changes: the panel
  // resized, the full view entered or left, the window, the tab selected (from no size).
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
      {/* Over what it shows, so nothing moves as it comes and goes; above the floating composer's line while that shows. */}
      {unreachable && (
        <div
          className="pointer-events-none absolute inset-x-0 bottom-[calc(0.75rem+var(--floating-lift,0px))] flex justify-center px-4"
          role="status"
          data-terminal-unreachable
        >
          <p className="max-w-full rounded-md border bg-background/95 px-3 py-1.5 text-center text-xs text-muted-foreground shadow-sm">
            {channelDown ? t("terminal.reconnecting") : t("terminal.offline")}
          </p>
        </div>
      )}
    </div>
  )
}

/**
 * Finds text in the terminal's screen and scrollback, in the find box
 * floating at its top right; closing it gives focus back to the terminal.
 */
function TerminalSearch({ terminalId }: { terminalId: string }) {
  const { t } = useTranslation()
  const manager = useTerminalManager()
  const [term, setTerm] = useState("")
  const [missing, setMissing] = useState(false)

  const find = (direction: FindDirection, value = term) => {
    const found = manager.find(terminalId, value, direction)
    setMissing(value !== "" && !found)
  }

  return (
    <FindBox
      label={t("terminal.search.label")}
      value={term}
      onChange={(value) => {
        setTerm(value)
        find("next", value)
      }}
      onStep={(direction) => find(direction)}
      onClose={() => manager.closeSearch(terminalId)}
      missing={missing}
    />
  )
}
