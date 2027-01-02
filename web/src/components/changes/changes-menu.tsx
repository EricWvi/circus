// The menu of a file's row in the Changes tab: a right click, a long press
// on a touch screen, or the context-menu key or Shift+F10 on the list's
// current row opens it, with the app's menu component, as the Files tab's
// rows do (one menu for every row: the row under the pointer, or focused,
// that carries `data-change-menu`). Insert path into message first, then
// Copy path, Open changes, and Open file (none for a file that is gone
// from the working tree, or a submodule). The paths given to the composer
// and to a file's tab are as the Files tab gives them: relative to the
// session's working directory, or absolute outside it; Copy path copies
// the absolute path on the device. Opening it changes nothing in the list
// and moves nothing; the choice runs once it has closed, focus first back
// where it was. A later step adds the writes here (stage, unstage,
// discard) as more items.

import { ClipboardCopyIcon, FileDiffIcon, FileIcon, TextCursorInputIcon } from "lucide-react"
import { useRef, useState, type MouseEvent as ReactMouseEvent, type PointerEvent as ReactPointerEvent, type ReactElement } from "react"
import { useTranslation } from "react-i18next"

import { absoluteGitPath } from "@/api/session-git"
import type { SessionGitStatus } from "@/api/types"
import { isKeyboardMenu } from "@/components/files/file-menu-paths"
import { useShowNotice } from "@/components/notice-context"
import { useComposerTarget } from "@/components/session/composer-target-context"
import { ContextMenu, ContextMenuContent, ContextMenuItem, ContextMenuSeparator, ContextMenuTrigger } from "@/components/ui/context-menu"
import { i18n } from "@/i18n/i18n"
import { copyText } from "@/lib/clipboard"

import type { ChangeRow } from "./changes-model"
import { opensFile, tabPathOf } from "./changes-paths"

type FileRow = Extract<ChangeRow, { type: "file" }>

/** What a choice of the menu does. */
type Action = "insertPath" | "copyPath" | "openChanges" | "openFile"

interface Target {
  row: FileRow
  element: HTMLElement
  returnFocus: HTMLElement | null
}

const entryOf = (node: EventTarget | null) => (node instanceof Element ? node.closest<HTMLElement>("[data-change-menu]") : null)

/**
 * The menu for the rows inside `children` (the list, which takes the
 * trigger's handlers). `rowByKey` finds a row by its key.
 */
export function ChangesMenu({
  status,
  rowByKey,
  onOpenChanges,
  onOpenFile,
  children,
}: {
  status: SessionGitStatus
  rowByKey: (key: string) => ChangeRow | undefined
  onOpenChanges: (row: FileRow) => void
  onOpenFile: (path: string) => void
  children: ReactElement
}) {
  const { t } = useTranslation()
  const composer = useComposerTarget()
  const showNotice = useShowNotice()
  const [target, setTarget] = useState<Target | null>(null)
  const chosen = useRef<Action | null>(null)

  const take = (event: { target: EventTarget | null; nativeEvent: Event }) => {
    const element = entryOf(event.target)
    const row = element ? rowByKey(element.dataset.changeMenu ?? "") : undefined
    if (!element || row?.type !== "file") return null
    const active = document.activeElement instanceof HTMLElement ? document.activeElement : null
    const next: Target = { row, element, returnFocus: isKeyboardMenu(event.nativeEvent) ? element : active }
    setTarget(next)
    return next
  }
  const onContextMenu = (event: ReactMouseEvent) => {
    if (!take(event)) event.preventDefault()
  }
  const onPointerDown = (event: ReactPointerEvent) => {
    if (event.pointerType !== "mouse") take(event)
  }
  // A right click doesn't focus the row: the list's current row stays.
  const onMouseDown = (event: ReactMouseEvent) => {
    if (event.button === 2 || (event.button === 0 && event.ctrlKey)) event.preventDefault()
  }

  const row = target?.row
  const path = row?.change.path ?? ""
  const tabPath = row ? tabPathOf(status, path) : null
  const insert = composer?.insert ?? null
  const insertReason = insert ? null : (composer?.reason ?? null)
  const canOpenFile = row !== undefined && opensFile(row) && tabPath !== null

  const run = (action: Action) => {
    if (!row) return
    if (action === "insertPath" && tabPath !== null) insert?.(tabPath)
    else if (action === "copyPath") {
      void copyText(absoluteGitPath(status.root, path)).then((copied) => {
        if (!copied) showNotice({ content: () => ({ text: i18n.t("common.copyFailed") }) })
      })
    } else if (action === "openChanges") onOpenChanges(row)
    else if (action === "openFile" && tabPath !== null) onOpenFile(tabPath)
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
        aria-label={t("changes.menu.label", { name: row?.name ?? "" })}
        onCloseAutoFocus={(event) => {
          event.preventDefault()
          const action = chosen.current
          chosen.current = null
          // Inserting moves focus to the composer, opening into the tab opened; anything else gives it back.
          if (action !== "insertPath" && action !== "openChanges" && action !== "openFile" && target?.returnFocus?.isConnected) {
            target.returnFocus.focus({ preventScroll: true })
          }
          if (action) run(action)
        }}
        data-change-menu-content={path}
      >
        <ContextMenuItem disabled={!insert || tabPath === null} onSelect={() => (chosen.current = "insertPath")} data-change-menu-item="insertPath">
          <TextCursorInputIcon />
          <span className="flex min-w-0 flex-col">
            <span>{t("changes.menu.insertPath")}</span>
            {insertReason && <span className="text-xs text-pretty text-muted-foreground">{insertReason}</span>}
          </span>
        </ContextMenuItem>
        <ContextMenuSeparator />
        <ContextMenuItem onSelect={() => (chosen.current = "copyPath")} data-change-menu-item="copyPath">
          <ClipboardCopyIcon />
          {t("files.menu.copyPath")}
        </ContextMenuItem>
        <ContextMenuItem onSelect={() => (chosen.current = "openChanges")} data-change-menu-item="openChanges">
          <FileDiffIcon />
          {t("changes.menu.openChanges")}
        </ContextMenuItem>
        {canOpenFile && (
          <ContextMenuItem onSelect={() => (chosen.current = "openFile")} data-change-menu-item="openFile">
            <FileIcon />
            {t("changes.menu.openFile")}
          </ContextMenuItem>
        )}
      </ContextMenuContent>
    </ContextMenu>
  )
}
