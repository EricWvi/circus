// The menu of an entry of the Files tab: a row of the tree, the top row's
// working directory name, a result of the search. A right click, a long
// press on a touch screen, or the context-menu key or Shift+F10 on the
// element that has focus opens it, with the app's menu component, as a
// tab's menu. One menu serves all the entries of a container: the entry
// is the element under the pointer (or focused) that carries
// `data-file-menu` (its path in the tree, `.` for the working directory),
// so a directory of 5,000 rows renders no menu of its own per row.
// Opening it changes nothing in the tree (a right click doesn't focus the
// row) and moves nothing; its choice runs once it has closed, focus first
// back where it was before: for a menu opened by the pointer, whatever had
// it (the tree's current row, the search field, the composer), so the
// tree's current row stays; for one opened by the keyboard, its entry.
//
// Every entry: Copy path, Copy relative path, Insert path in message. A
// file (a link found to be one too): Download and Save as attachment,
// after the copy items (see `file-take.ts`). A directory (the top row's
// working directory too): Open in terminal, last, which opens a terminal
// tab whose shell starts there, as the new tab's Terminal card does.
// What is disabled says why under its name.

import { ClipboardCopyIcon, CopyIcon, DownloadIcon, PaperclipIcon, SquareTerminalIcon, TextCursorInputIcon } from "lucide-react"
import { useRef, useState, type MouseEvent as ReactMouseEvent, type PointerEvent as ReactPointerEvent, type ReactElement } from "react"
import { useTranslation } from "react-i18next"

import { useTabPanel } from "@/components/library/tab-panel-context"
import { useShowNotice } from "@/components/notice-context"
import { useComposerTarget } from "@/components/session/composer-target-context"
import { useStartTerminal } from "@/components/terminal/start-terminal"
import { useTerminalBlocker } from "@/components/terminal/terminal-blocker"
import { ContextMenu, ContextMenuContent, ContextMenuItem, ContextMenuSeparator, ContextMenuTrigger } from "@/components/ui/context-menu"
import { Spinner } from "@/components/ui/spinner"
import { i18n } from "@/i18n/i18n"
import { copyText } from "@/lib/clipboard"
import { blockerText } from "@/lib/terminal-availability"

import { absolutePathOf, isKeyboardMenu, type FileMenuAction } from "./file-menu-paths"
import { useFileTake } from "./file-take"

/** The entry a menu acts on: its path in the tree, its kind, its element, where focus goes back to. */
interface Target {
  path: string
  kind: string | undefined
  element: HTMLElement
  returnFocus: HTMLElement | null
}

/** The entry an event happened on: the nearest element with `data-file-menu`. */
const entryOf = (node: EventTarget | null) => (node instanceof Element ? node.closest<HTMLElement>("[data-file-menu]") : null)

/**
 * The menu for the entries inside `children` (the container, which takes
 * the trigger's handlers). `root`: the working directory's absolute path on
 * the device.
 */
export function FileMenu({ root, children }: { root: string; children: ReactElement }) {
  const { t } = useTranslation()
  const composer = useComposerTarget()
  const showNotice = useShowNotice()
  const [target, setTarget] = useState<Target | null>(null)
  const chosen = useRef<FileMenuAction | null>(null)

  /** The entry for an event, kept as what the menu acts on; null: none here. */
  const take = (event: { target: EventTarget | null; nativeEvent: Event }) => {
    const element = entryOf(event.target)
    if (!element) return null
    const active = document.activeElement instanceof HTMLElement ? document.activeElement : null
    const next: Target = {
      path: element.dataset.fileMenu ?? ".",
      kind: element.dataset.kind,
      element,
      // Opened by the keyboard: the row itself when it takes focus; else what had focus.
      returnFocus: isKeyboardMenu(event.nativeEvent) && element.hasAttribute("tabindex") ? element : active,
    }
    setTarget(next)
    return next
  }

  const onContextMenu = (event: ReactMouseEvent) => {
    // No entry here: no menu (and not the browser's, inside the list).
    if (!take(event)) event.preventDefault()
  }
  // A long press opens the menu without a contextmenu event: the entry is taken as it starts.
  const onPointerDown = (event: ReactPointerEvent) => {
    if (event.pointerType !== "mouse") take(event)
  }
  // A right click doesn't focus the row: the tree's current row stays.
  const onMouseDown = (event: ReactMouseEvent) => {
    if (event.button === 2 || (event.button === 0 && event.ctrlKey)) event.preventDefault()
  }

  const relative = target?.path ?? "."
  const absolute = absolutePathOf(root, relative)
  const insert = composer?.insert ?? null
  const insertReason = insert ? null : (composer?.reason ?? null)
  const file = target?.kind === "file"
  const directory = target?.kind === "directory"
  const taking = useFileTake(relative)
  const panel = useTabPanel()
  const startTerminal = useStartTerminal()
  const terminalBlocker = useTerminalBlocker()
  // Where the page has terminals; disabled for the Terminal card's reasons.
  const terminal = panel?.openTerminal && startTerminal && terminalBlocker !== undefined ? { open: panel.openTerminal, start: startTerminal } : null
  const terminalReason = terminalBlocker ? blockerText(terminalBlocker) : null

  const run = (action: FileMenuAction) => {
    if (action === "copyPath" || action === "copyRelativePath") {
      // Where neither the copy command nor the Clipboard API copies, the floating notice says so.
      void copyText(action === "copyPath" ? absolute : relative).then((copied) => {
        if (!copied) showNotice({ content: () => ({ text: i18n.t("common.copyFailed") }) })
      })
    }
    else if (action === "insertPath") insert?.(relative)
    else if (action === "save") taking?.save()
    else if (action === "openInTerminal" && terminal && target) {
      const at = relative === "." ? "" : relative
      terminal.open(terminal.start(target.element, at), at)
    }
  }

  return (
    <ContextMenu
      onOpenChange={(open) => {
        if (open) target?.element.setAttribute("data-menu-open", "")
        else target?.element.removeAttribute("data-menu-open")
      }}
    >
      <ContextMenuTrigger asChild onContextMenu={onContextMenu} onPointerDown={onPointerDown} onMouseDown={onMouseDown}>
        {children}
      </ContextMenuTrigger>
      <ContextMenuContent
        className="w-auto max-w-72 min-w-48"
        aria-label={t("files.menu.label", { name: relative })}
        onCloseAutoFocus={(event) => {
          event.preventDefault()
          const action = chosen.current
          chosen.current = null
          // Inserting moves focus to the composer, a terminal takes it in its tab; anything else gives it back.
          if (action !== "insertPath" && action !== "openInTerminal" && target?.returnFocus?.isConnected) target.returnFocus.focus({ preventScroll: true })
          if (action) run(action)
        }}
        data-file-menu-content={relative}
      >
        <ContextMenuItem disabled={!insert} onSelect={() => (chosen.current = "insertPath")} data-file-menu-item="insertPath">
          <TextCursorInputIcon />
          {/* Why not, in the composer's own words. */}
          <Reasoned text={t("files.menu.insertPath")} reason={insertReason} />
        </ContextMenuItem>
        <ContextMenuSeparator />
        <ContextMenuItem onSelect={() => (chosen.current = "copyPath")} data-file-menu-item="copyPath">
          <ClipboardCopyIcon />
          {t("files.menu.copyPath")}
        </ContextMenuItem>
        <ContextMenuItem onSelect={() => (chosen.current = "copyRelativePath")} data-file-menu-item="copyRelativePath">
          <CopyIcon />
          {t("files.menu.copyRelativePath")}
        </ContextMenuItem>
        {file && taking && (
          <>
            <ContextMenuSeparator />
            {taking.downloadBlocked === null ? (
              <ContextMenuItem asChild data-file-menu-item="download">
                <a href={taking.downloadUrl} download={relative.slice(relative.lastIndexOf("/") + 1)}>
                  <DownloadIcon />
                  {t("files.menu.download")}
                </a>
              </ContextMenuItem>
            ) : (
              <ContextMenuItem disabled data-file-menu-item="download">
                <DownloadIcon />
                <Reasoned text={t("files.menu.download")} reason={taking.downloadBlocked} />
              </ContextMenuItem>
            )}
            <ContextMenuItem disabled={taking.saveBlocked !== null} onSelect={() => (chosen.current = "save")} data-file-menu-item="save">
              {taking.saving ? <Spinner aria-hidden role={undefined} aria-label={undefined} /> : <PaperclipIcon />}
              <Reasoned text={t("files.menu.save")} reason={taking.saveBlocked} />
            </ContextMenuItem>
          </>
        )}
        {directory && terminal && (
          <>
            <ContextMenuSeparator />
            <ContextMenuItem disabled={terminalReason !== null} onSelect={() => (chosen.current = "openInTerminal")} data-file-menu-item="openInTerminal">
              <SquareTerminalIcon />
              {/* Why not, in the Terminal card's words. */}
              <Reasoned text={t("files.menu.openInTerminal")} reason={terminalReason} />
            </ContextMenuItem>
          </>
        )}
      </ContextMenuContent>
    </ContextMenu>
  )
}

/** An item's name, and under it why it is disabled. */
function Reasoned({ text, reason }: { text: string; reason: string | null }) {
  return (
    <span className="flex min-w-0 flex-col">
      <span>{text}</span>
      {reason && <span className="text-xs text-pretty text-muted-foreground">{reason}</span>}
    </span>
  )
}
