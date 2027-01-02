// What each kind of tab of the session page's panel shows, and its icon in
// the tab row. The kinds themselves (which of these each takes, its title,
// whether it stays mounted) are in `tab-kinds.ts`.

import { FolderTreeIcon, GitCompareArrowsIcon, LayoutGridIcon, PaperclipIcon, SquareTerminalIcon } from "lucide-react"
import { useId, useRef, type ReactNode } from "react"
import { useTranslation } from "react-i18next"

import { useLedgerAndIssues } from "@/api/hooks"
import { useOpenIssueCount } from "@/api/issue-hooks"
import { useAttachment, useLibraryItem } from "@/api/library-hooks"
import { fileName } from "@/api/session-files"
import type { SessionGitSide } from "@/api/session-git"
import { ChangesCard } from "@/components/changes/changes-card"
import { useChangesCard, type ChangesCardBlocker } from "@/components/changes/changes-card-state"
import { UnsafeRepositorySentence } from "@/components/changes/unsafe-repository"
import { joinSentences } from "@/components/changes/changes-text"
import { useSessionFilesInfo } from "@/components/files/files-info"
import { PROJECT_TAB_ICONS, PROJECT_TAB_TITLES } from "@/components/project-pages/project-tab-kinds"
import { isAttachment } from "@/lib/library-refs"
import type { ChangesViewState, DiffLayout, FilesTreeState, PanelPlace, ProjectPlace, ProjectTabKind, ProjectView, StoredTab } from "@/lib/tab-panel"
import { MAX_TERMINALS_PER_SESSION } from "@/api/terminals"
import { blockerText } from "@/lib/terminal-availability"
import { cn } from "@/lib/utils"

import { HeaderEntryCount } from "@/components/session/header-entry"
import { useNewSessionGate } from "@/components/session/new-session-gate"
import { useTerminalBlocker } from "@/components/terminal/terminal-blocker"
import { TerminalCard, TerminalStarting } from "@/components/terminal/terminal-new"

import { AttachmentsPane } from "./attachments-pane"
import { LibraryIcon } from "./library-chip"
import { LibraryPreviewPane } from "./library-preview"
import { BLOCKED_LINE_ID } from "./tab-panel-context"

/** What a tab's content is given. */
export interface TabContentProps<T> {
  tab: T
  /** The session whose attachments the page has. */
  sessionId: string
  /** The project the page is of (its Ledger, issues and memory). */
  projectId: string
  /** Shows another place in a kept tab (a preview's folder, a file opened from the attachments). */
  navigate: (place: PanelPlace) => void
  /** Turns a new tab into the attachments. */
  chooseAttachments: () => void
  /** Makes a new tab wait for the terminal that `request` (a CreateTerminal client request id) creates. */
  chooseTerminal: (request: string) => void
  /** Turns a new tab into the session's files (or selects their tab). */
  chooseFiles: () => void
  /** Turns a new tab into what changed in the session's repository (or selects its tab). */
  chooseChanges: () => void
  /** Keeps what a Changes tab shows. */
  setChangesView: (view: ChangesViewState) => void
  /** Opens a changed file's diff on a side (its path relative to the repository's root) in a tab of its own, or selects it. */
  openDiff: (path: string, side: SessionGitSide) => void
  /** Keeps the layout the user chose for a diff's tab. */
  setDiffLayout: (layout: DiffLayout) => void
  /** Closes the tab (as its close button does). */
  close: () => void
  /** Turns a new tab into one of the project's pages (or selects its tab). */
  chooseProject: (kind: ProjectTabKind) => void
  /** Moves a project page's tab to another place of its page (the page's own links, inside the tab). */
  goPlace: (place: ProjectPlace) => void
  /** Shows another of the project's pages in its tab, at `place` (a link from one page to another). */
  openProject: (kind: ProjectTabKind, place: ProjectPlace) => void
  /** Keeps how a project page's tab was left (what changed of it: its scrolls, its filter). */
  setView: (view: ProjectView) => void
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
type DiffTab = Extract<StoredTab, { kind: "diff" }>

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

export function ChangesTabIcon() {
  return <GitCompareArrowsIcon className={iconClass} aria-hidden />
}

/** A diff's tab: its file's icon, by its name. */
export function DiffTabIcon({ tab }: { tab: DiffTab }) {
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
export function NewTabContent({ tab, projectId, visible, chooseAttachments, chooseTerminal, chooseFiles, chooseChanges, chooseProject }: TabContentProps<NewTab>) {
  if (tab.terminalRequest) return <TerminalStarting request={tab.terminalRequest} directory={tab.terminalDirectory} />
  return (
    // In the middle of the tab sideways, and a little above the middle
    // (two parts of the free height over it, three under): dead center
    // looks low. The line under the cards (why a card is disabled) hangs
    // below the group without taking room, so the group is placed by its
    // heading and cards and the line moves nothing.
    <div className="grid h-full min-h-0 grid-rows-[2fr_auto_3fr] justify-items-center overflow-auto p-4">
      <OpenCards
        single
        className="row-start-2"
        projectId={projectId}
        visible={visible}
        chooseTerminal={chooseTerminal}
        chooseFiles={chooseFiles}
        chooseChanges={chooseChanges}
        chooseAttachments={chooseAttachments}
        chooseProject={chooseProject}
      />
    </div>
  )
}

/**
 * The group of cards that open a tab: "Terminal", "Files", "Changes" and
 * "Attachments", then the project's "Ledger", "Issues" (both while the
 * project keeps them) and "Memory", under the heading "Open", and the line
 * under them that says why one is disabled (it hangs below the group,
 * taking no room). A new tab's, and the new session page's above its
 * composer: there the session's cards first make the project's draft
 * (`NewSessionGate`), and the terminal's card asks for a terminal the tab
 * it opens starts. While the draft is being made, a card pressed again
 * does nothing and another card waits for the same draft, so each press
 * opens one tab; `single` (a new tab, which turns into what it opens): the
 * first press alone counts. The project's cards need no draft and are
 * never disabled. `visible`: the cards are on screen (the issues' count and
 * the repository's changes are read only then).
 */
export function OpenCards({
  className,
  single = false,
  projectId,
  visible = true,
  chooseTerminal,
  chooseFiles,
  chooseChanges,
  chooseAttachments,
  chooseProject,
}: {
  className?: string
  single?: boolean
  projectId: string
  visible?: boolean
  chooseTerminal: (request: string) => void
  chooseFiles: () => void
  chooseChanges: () => void
  chooseAttachments: () => void
  chooseProject: (kind: ProjectTabKind) => void
}) {
  const { t } = useTranslation()
  const headingId = useId()
  const gate = useNewSessionGate()
  const card =
    "flex h-20 min-w-0 flex-col items-start justify-between rounded-lg border p-3 text-left text-sm outline-none focus-visible:ring-2 focus-visible:ring-ring/50"
  // The cards waiting for the draft being made.
  const waiting = useRef(new Set<string>())
  // With a draft, the choice at once; before it, once it is made.
  const gated = (name: string, choose: () => void) => {
    if (!gate || gate.current() !== null) return choose()
    if (waiting.current.has(name) || (single && waiting.current.size > 0)) return
    waiting.current.add(name)
    void gate
      .ensure()
      .then((draft) => {
        if (draft !== null) choose()
      })
      .finally(() => waiting.current.delete(name))
  }
  const attachmentsEnabled = !gate?.blocker
  // Without the Ledger and issues, their cards aren't there at all.
  const ledgerAndIssues = useLedgerAndIssues(projectId) === true
  // The repository's counts, read while the cards are on screen: the Changes card's and the line's.
  const changes = useChangesCard(visible)
  return (
    <section aria-labelledby={headingId} className={cn("relative flex w-full max-w-md flex-col gap-2", className)} data-new-tab>
      <h2 id={headingId} className="text-xs font-medium text-muted-foreground">
        {t("tabPanel.open")}
      </h2>
      <div className="grid grid-cols-[repeat(auto-fit,minmax(8rem,1fr))] gap-2">
        <TerminalCard className={card} onChoose={(request) => gated("terminal", () => chooseTerminal(request))} />
        <FilesCard className={card} onChoose={() => gated("files", chooseFiles)} />
        <ChangesCard className={card} state={changes} onChoose={() => gated("changes", chooseChanges)} />
        <button
          type="button"
          disabled={!attachmentsEnabled}
          aria-describedby={attachmentsEnabled ? undefined : BLOCKED_LINE_ID}
          className={cn(card, attachmentsEnabled ? "cursor-pointer hover:bg-muted" : "cursor-not-allowed text-muted-foreground opacity-60")}
          onClick={() => gated("attachments", chooseAttachments)}
          data-attachments-card
        >
          <PaperclipIcon className={cn("size-4", attachmentsEnabled && "text-muted-foreground")} aria-hidden />
          <span className="truncate">{t("attachments.title")}</span>
        </button>
        {ledgerAndIssues && <ProjectCard className={card} kind="ledger" onChoose={() => chooseProject("ledger")} />}
        {ledgerAndIssues && (
          <IssuesCard className={card} projectId={projectId} enabled={visible} onChoose={() => chooseProject("issues")} />
        )}
        <ProjectCard className={card} kind="memory" onChoose={() => chooseProject("memory")} />
      </div>
      <BlockedLine changes={changes.blocker} />
    </section>
  )
}

/**
 * A card that opens one of the project's pages in a tab: never disabled (it
 * needs no session). `count`: beside its icon, for the eye; `countLabel`:
 * the same after its name, for screen readers.
 */
function ProjectCard({
  className,
  kind,
  onChoose,
  count,
  countLabel,
}: {
  className: string
  kind: ProjectTabKind
  onChoose: () => void
  count?: ReactNode
  countLabel?: string | null
}) {
  const { t } = useTranslation()
  const Icon = PROJECT_TAB_ICONS[kind]
  return (
    <button type="button" className={cn(className, "cursor-pointer hover:bg-muted")} onClick={onChoose} data-project-card={kind}>
      <span className="flex w-full items-center justify-between gap-2">
        <Icon className="size-4 text-muted-foreground" aria-hidden />
        {count}
      </span>
      <span className="truncate">
        {t(PROJECT_TAB_TITLES[kind])}
        {countLabel && <span className="sr-only">{` ${countLabel}`}</span>}
      </span>
    </button>
  )
}

/**
 * The issues' card, with how many of the project's issues are open (read
 * while the card is on screen): the round count of the session header's
 * entries, "+" when there are more than a page, nothing at zero. It takes
 * no room of the card's line, so nothing moves when it comes.
 */
function IssuesCard({ className, projectId, enabled, onChoose }: { className: string; projectId: string; enabled: boolean; onChoose: () => void }) {
  const { t } = useTranslation()
  const open = useOpenIssueCount(projectId, { enabled }).data
  const shown = open !== undefined && open.count > 0 ? open : null
  return (
    <ProjectCard
      className={className}
      kind="issues"
      onChoose={onChoose}
      count={shown && <HeaderEntryCount count={shown.count} more={shown.more} className="inline" />}
      countLabel={shown && t("tabPanel.openIssues", { number: `${shown.count}${shown.more ? "+" : ""}` })}
    />
  )
}

/** The new tab's "Files" card: the session's working directory on its device. None where the page has no files. */
function FilesCard({ className, onChoose }: { className: string; onChoose: () => void }) {
  const { t } = useTranslation()
  const info = useSessionFilesInfo()
  const gate = useNewSessionGate()
  // The new session page's before its draft: the card is there, for the draft it makes.
  if (!info && !gate) return null
  const enabled = gate ? !gate.blocker && !(info === null && gate.offline) && (info?.blocker ?? null) === null : info!.blocker === null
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
 * there (two lines), so it moves nothing. The Terminal, Files and Changes
 * cards' reasons come from one ordered list (archived, the folder,
 * offline, then the terminal's own: the limit and the service), so when
 * they are disabled for one of the shared reasons the line says it once
 * for all; the Changes card's own (no repository, no git, Git refusing the
 * repository with the command that trusts it) follows the terminal's own,
 * in a sentence of its own.
 */
function BlockedLine({ changes }: { changes: ChangesCardBlocker | null }) {
  const { t } = useTranslation()
  const terminal = useTerminalBlocker()
  const info = useSessionFilesInfo()
  const gate = useNewSessionGate()
  // Before the new session page's draft: its device offline is the draft's.
  const files = info?.blocker ?? (gate?.offline && info === null ? "offline" : null)
  // What keeps every card from the draft comes first; "loading" is brief and says nothing.
  const blocker = gate?.blocker ?? null
  // The Changes card's own reason, said of the chosen location on the new session page
  // (Git refusing the repository is said in the sentence below, the command in it).
  const changesText =
    changes === null || changes === "unsafe" ? null : t(gate ? `tabPanel.blocked.location${changes === "noGit" ? "NoGit" : "NotRepository"}` : `tabPanel.blocked.${changes}`)
  const text =
    blocker !== null
      ? blocker === "loading"
        ? null
        : t(`tabPanel.blocked.${blocker}`)
      : files
        ? // The new session page has no session yet: its words are about the chosen location.
          t(gate && files === "offline" ? "tabPanel.blocked.locationOffline" : gate && files === "folder" ? "tabPanel.blocked.locationFolder" : `tabPanel.blocked.${files}`)
        : joinSentences([terminal ? (gate && terminal === "limit" ? t("tabPanel.blocked.newLimit", { count: MAX_TERMINALS_PER_SESSION }) : blockerText(terminal)) : null, changesText]) || null
  const unsafe = blocker === null && !files && changes === "unsafe"
  return (
    <p
      id={BLOCKED_LINE_ID}
      className="absolute inset-x-0 top-full mt-2 min-h-10 text-sm text-muted-foreground"
      data-terminal-blocked={terminal ?? undefined}
      data-files-blocked={files ?? undefined}
      data-changes-blocked={changes ?? undefined}
      data-draft-blocked={blocker ?? undefined}
    >
      {text}
      {unsafe && (
        <>
          {/* After the terminal's sentence: a space, but none after a full-width stop. */}
          {text && !/[。！？]$/.test(text) && " "}
          <UnsafeRepositorySentence path={info?.cwd ?? ""} />
        </>
      )}
    </p>
  )
}
