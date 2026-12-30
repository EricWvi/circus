// What each kind of tab of the session page's panel shows, and its icon in
// the tab row. The kinds themselves (which of these each takes, its title,
// whether it stays mounted) are in `tab-kinds.ts`.

import { FolderTreeIcon, LayoutGridIcon, PaperclipIcon, SquareTerminalIcon } from "lucide-react"
import { useId } from "react"
import { useTranslation } from "react-i18next"

import { useAttachment, useLibraryItem } from "@/api/library-hooks"
import { fileName } from "@/api/session-files"
import { useSessionFilesInfo } from "@/components/files/files-info"
import { isAttachment } from "@/lib/library-refs"
import type { FilesTreeState, PanelPlace, StoredTab } from "@/lib/tab-panel"
import { blockerText } from "@/lib/terminal-availability"
import { cn } from "@/lib/utils"

import { useTerminalBlocker } from "@/components/terminal/terminal-blocker"
import { TerminalCard, TerminalStarting } from "@/components/terminal/terminal-new"

import { AttachmentsPane } from "./attachments-pane"
import { LibraryIcon } from "./library-chip"
import { LibraryPreviewPane } from "./library-preview"
import { BLOCKED_LINE_ID } from "./tab-panel-context"

/** What a tab's content is given. */
export interface TabContentProps<T> {
  tab: T
  /** The session whose attachments the page has; null where it has none (an agent's). */
  sessionId: string | null
  /** Shows another place in a kept tab (a preview's folder, a file opened from the attachments). */
  navigate: (place: PanelPlace) => void
  /** Turns a new tab into the attachments. */
  chooseAttachments: () => void
  /** Makes a new tab wait for the terminal that `request` (a CreateTerminal client request id) creates. */
  chooseTerminal: (request: string) => void
  /** Turns a new tab into the session's files (or selects their tab). */
  chooseFiles: () => void
  /**
   * Opens a file of the session's working directory in a tab of its own
   * (or selects its tab); `line`: a 1-based line to show and mark.
   */
  openFile: (path: string, sizeBytes?: number, line?: number) => void
  /**
   * Shows a file of the working directory (its relative path) in the
   * session's Files tab, selected (opened at the end when there is none),
   * its row in view with focus.
   */
  showInFiles: (path: string) => void
  /** Keeps what a Files tab's tree shows. */
  setTree: (tree: FilesTreeState) => void
  /** Notes that a file's tab has done what its line request `seq` asks (shown it, or said it is past what is shown). */
  setLineHandled: (seq: number) => void
  /** Keeps whether a file's tab's last read timed out. */
  setTimedOut: (timedOut: boolean) => void
  /** It is shown: its tab is selected and the panel (or the phone's sheet) is shown. */
  visible: boolean
  /**
   * How many times its tab's menu's Refresh was chosen (kinds with
   * `refresh`): each time it changes, the content reads again everything it
   * shows.
   */
  refreshes: number
}

type Preview = Extract<StoredTab, { kind: "preview" }>
type Attachments = Extract<StoredTab, { kind: "attachments" }>
type NewTab = Extract<StoredTab, { kind: "new" }>
type FileTab = Extract<StoredTab, { kind: "file" }>

const iconClass = "size-4 shrink-0"

/** A preview's icon: its file's kind, a folder's once the item is read (from the chip's read, usually). */
export function PreviewTabIcon({ tab }: { tab: Preview }) {
  const { origin } = tab
  const attachment = isAttachment(origin)
  const whole = origin.path === undefined
  const libraryItem = useLibraryItem(origin.itemId, { staleTime: 60_000, enabled: whole && !attachment })
  const attachmentItem = useAttachment(origin.sessionId ?? "", origin.itemId, {
    version: origin.version,
    enabled: whole && attachment,
  })
  const kind = whole && (attachment ? attachmentItem : libraryItem).data?.kind === "folder" ? "folder" : "file"
  return <LibraryIcon name={origin.name} kind={kind} className={iconClass} />
}

export function FilesTabIcon() {
  return <FolderTreeIcon className={iconClass} aria-hidden />
}

/** A file of the working directory: its kind's icon, by its name. */
export function FileTabIcon({ tab }: { tab: FileTab }) {
  return <LibraryIcon name={fileName(tab.path)} kind="file" className={iconClass} />
}

export function AttachmentsTabIcon() {
  return <PaperclipIcon className={iconClass} aria-hidden />
}

/** A supplied tab whose source hasn't listed it yet: a terminal's, as only terminals are supplied. */
export function PendingTabIcon() {
  return <SquareTerminalIcon className={cn(iconClass, "opacity-50")} aria-hidden />
}

/** What a supplied tab not listed yet shows: nothing, in the room its content will take. */
export function PendingTabContent() {
  return <div className="h-full min-h-0 bg-background" data-tab-pending />
}

/** A new tab's icon: a terminal's once it waits for one. */
export function NewTabIcon({ tab }: { tab: NewTab }) {
  return tab.terminalRequest ? <SquareTerminalIcon className={iconClass} aria-hidden /> : <LayoutGridIcon className={iconClass} aria-hidden />
}

export function PreviewTabContent({ tab, navigate }: TabContentProps<Preview>) {
  return <LibraryPreviewPane view={tab.view} onNavigate={navigate} />
}

/** The attachments, or a file opened from them with the way back. */
export function AttachmentsTabContent({ tab, sessionId, navigate }: TabContentProps<Attachments>) {
  if (sessionId === null) return null
  return tab.place === "attachments" ? (
    <AttachmentsPane sessionId={sessionId} onOpen={(ref) => navigate({ ref, back: "attachments" })} />
  ) : (
    <LibraryPreviewPane view={tab.place} onNavigate={navigate} />
  )
}

/**
 * A new tab: what can be opened in it, as cards. Choosing one turns this
 * tab into it; a terminal's card first shows the terminal starting.
 */
export function NewTabContent({ tab, chooseAttachments, chooseTerminal, chooseFiles }: TabContentProps<NewTab>) {
  const { t } = useTranslation()
  const headingId = useId()
  if (tab.terminalRequest) return <TerminalStarting request={tab.terminalRequest} directory={tab.terminalDirectory} />
  const card =
    "flex h-20 min-w-0 flex-col items-start justify-between rounded-lg border p-3 text-left text-sm outline-none focus-visible:ring-2 focus-visible:ring-ring/50"
  return (
    // In the middle of the tab sideways, and a little above the middle
    // (two parts of the free height over it, three under): dead center
    // looks low. The line under the cards (why a card is disabled) hangs
    // below the group without taking room, so the group is placed by its
    // heading and cards and the line moves nothing.
    <div className="grid h-full min-h-0 grid-rows-[2fr_auto_3fr] justify-items-center overflow-auto p-4">
    <section aria-labelledby={headingId} className="relative row-start-2 flex w-full max-w-md flex-col gap-2" data-new-tab>
      <h2 id={headingId} className="text-xs font-medium text-muted-foreground">
        {t("tabPanel.open")}
      </h2>
      <div className="grid grid-cols-[repeat(auto-fit,minmax(8rem,1fr))] gap-2">
        <TerminalCard className={card} onChoose={chooseTerminal} />
        <FilesCard className={card} onChoose={chooseFiles} />
        <button type="button" className={cn(card, "cursor-pointer hover:bg-muted")} onClick={chooseAttachments}>
          <PaperclipIcon className="size-4 text-muted-foreground" aria-hidden />
          <span className="truncate">{t("attachments.title")}</span>
        </button>
      </div>
      <BlockedLine />
    </section>
    </div>
  )
}

/** The new tab's "Files" card: the session's working directory on its device. None where the page has no files (an agent's). */
function FilesCard({ className, onChoose }: { className: string; onChoose: () => void }) {
  const { t } = useTranslation()
  const info = useSessionFilesInfo()
  if (!info) return null
  const enabled = info.blocker === null
  return (
    <button
      type="button"
      disabled={!enabled}
      aria-describedby={enabled ? undefined : BLOCKED_LINE_ID}
      className={cn(className, enabled ? "cursor-pointer hover:bg-muted" : "cursor-not-allowed text-muted-foreground opacity-60")}
      onClick={onChoose}
      data-files-card
    >
      <FolderTreeIcon className={cn("size-4", enabled && "text-muted-foreground")} aria-hidden />
      <span className="truncate">{t("tabPanel.files")}</span>
    </button>
  )
}

/**
 * The line under the cards: why a card is disabled. Its room is always
 * there (two lines), so it moves nothing. The two cards' reasons come
 * from one ordered list (archived, the folder, offline, then the
 * terminal's own: the limit and the service), so when both are disabled
 * it is for the same reason, and the line says it once for both.
 */
function BlockedLine() {
  const { t } = useTranslation()
  const terminal = useTerminalBlocker()
  const files = useSessionFilesInfo()?.blocker ?? null
  const text = files ? t(`tabPanel.blocked.${files}`) : terminal ? blockerText(terminal) : null
  return (
    <p
      id={BLOCKED_LINE_ID}
      className="absolute inset-x-0 top-full mt-2 min-h-10 text-sm text-muted-foreground"
      data-terminal-blocked={terminal ?? undefined}
      data-files-blocked={files ?? undefined}
    >
      {text}
    </p>
  )
}
