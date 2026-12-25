// What each kind of tab of the session page's panel shows, and its icon in
// the tab row. The kinds themselves (which of these each takes, its title,
// whether it stays mounted) are in `tab-kinds.ts`.

import { LayoutGridIcon, PaperclipIcon, SquareTerminalIcon } from "lucide-react"
import { useId } from "react"
import { useTranslation } from "react-i18next"

import { useAttachment, useLibraryItem } from "@/api/library-hooks"
import { isAttachment } from "@/lib/library-refs"
import type { PanelPlace, StoredTab } from "@/lib/tab-panel"
import { cn } from "@/lib/utils"

import { TerminalBlockedLine, TerminalCard, TerminalStarting } from "@/components/terminal/terminal-new"

import { AttachmentsPane } from "./attachments-pane"
import { LibraryIcon } from "./library-chip"
import { LibraryPreviewPane } from "./library-preview"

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
  /** It is shown: its tab is selected and the panel (or the phone's sheet) is shown. */
  visible: boolean
}

type Preview = Extract<StoredTab, { kind: "preview" }>
type Attachments = Extract<StoredTab, { kind: "attachments" }>
type NewTab = Extract<StoredTab, { kind: "new" }>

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
export function NewTabContent({ tab, chooseAttachments, chooseTerminal }: TabContentProps<NewTab>) {
  const { t } = useTranslation()
  const headingId = useId()
  if (tab.terminalRequest) return <TerminalStarting request={tab.terminalRequest} />
  const card =
    "flex h-20 min-w-0 flex-col items-start justify-between rounded-lg border p-3 text-left text-sm outline-none focus-visible:ring-2 focus-visible:ring-ring/50"
  return (
    // At the top, so the line under the cards (why a terminal can't be
    // opened) moves nothing above it.
    <section aria-labelledby={headingId} className="flex flex-col gap-2 p-4" data-new-tab>
      <h2 id={headingId} className="text-xs font-medium text-muted-foreground">
        {t("tabPanel.open")}
      </h2>
      <div className="grid grid-cols-[repeat(auto-fill,minmax(9rem,1fr))] gap-2">
        <TerminalCard className={card} onChoose={chooseTerminal} />
        <button type="button" className={cn(card, "cursor-pointer hover:bg-muted")} onClick={chooseAttachments}>
          <PaperclipIcon className="size-4 text-muted-foreground" aria-hidden />
          <span className="truncate">{t("attachments.title")}</span>
        </button>
      </div>
      <TerminalBlockedLine />
    </section>
  )
}
