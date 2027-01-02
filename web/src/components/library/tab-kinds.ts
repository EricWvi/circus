// The kinds of tab the session page's panel has: what each shows, its icon
// and title in the tab row, whether its content stays mounted, whether it
// asks before closing. A new kind is added here: its tab type (kept by this
// browser in `StoredTab` of `lib/tab-panel.ts`, or supplied from elsewhere
// in `SuppliedTab` below), an entry of `TAB_KINDS`, and its components in
// `tab-contents.tsx`. TypeScript asks for the entry once the type is there.

import type { TFunction } from "i18next"
import { useMemo, type ComponentType } from "react"

import {
  isTerminalTabId,
  terminalIdOf,
  terminalTabId,
  terminalTitle,
  useTerminalSession,
  type TerminalTab,
} from "@/components/terminal/terminal-context"
import { TerminalTabContent, TerminalTabIcon } from "@/components/terminal/terminal-tab"
import { boundTree, type RowTab, type StoredTab } from "@/lib/tab-panel"
import { abandonTerminalRequest, closeTerminalTab, closeTerminalTabs } from "@/state/terminal-close"
import { useSessionTerminals, useTerminalManager, useTerminals } from "@/state/use-terminals"

import { fileName } from "@/api/session-files"
import { ChangesTabContent } from "@/components/changes/changes-tab"
import { DiffTabContent } from "@/components/changes/diff-tab"
import { FileTabContent } from "@/components/files/file-tab"
import { markFilesChanged } from "@/components/files/files-freshness"
import { FilesTabContent } from "@/components/files/files-tab"
import { dropSearch } from "@/components/files/search-kept"
import { ProjectTabContent, ProjectTabIcon } from "@/components/project-pages/project-tab"
import { PROJECT_TAB_TITLES } from "@/components/project-pages/project-tab-kinds"

import {
  AttachmentsTabContent,
  AttachmentsTabIcon,
  ChangesTabIcon,
  DiffTabIcon,
  FilesTabIcon,
  FileTabIcon,
  NewTabContent,
  NewTabIcon,
  PendingTabContent,
  PendingTabIcon,
  PreviewTabContent,
  PreviewTabIcon,
  type TabContentProps,
} from "./tab-contents"

/**
 * A tab whose existence comes from elsewhere than this browser (a list the
 * server keeps per session); only its place in the row and whether it is
 * selected are kept here: a terminal.
 */
export type SuppliedTab = TerminalTab | PendingTab

/**
 * A place in the row for a supplied tab its source hasn't listed yet (on
 * a reload, before the terminal list has come): it keeps the tab's place,
 * its selection and the panel's width, and shows nothing, until the list
 * says what it is or that it is gone.
 */
export interface PendingTab {
  id: string
  kind: "pending"
}

/** Every tab of the row. */
export type PanelTab = StoredTab | SuppliedTab

export interface TabKind<T extends RowTab> {
  /** Its icon in the tab row. */
  Icon: ComponentType<{ tab: T }>
  /** Its title in the tab row (truncated there). */
  title: (tab: T, t: TFunction) => string
  /** What it shows while selected. */
  Content: ComponentType<TabContentProps<T>>
  /**
   * Its content stays mounted while another tab is selected or the panel
   * is hidden (a terminal must not be torn down); otherwise it unmounts.
   */
  keepMounted: boolean
  /** Asks before the tab closes; resolving false keeps it open. */
  confirmClose?: (tab: T) => Promise<boolean>
  /**
   * Closes several of its tabs closed together (a tab's menu), asking once
   * for all where `confirmClose` would ask for each: resolves the ids of
   * those that closed, and whether the user went on (false: the other tabs
   * asked for stay open too).
   */
  confirmCloseMany?: (tabs: T[]) => Promise<{ closed: string[]; proceed: boolean }>
  /** After the tab closed. */
  closed?: (tab: T) => void
  /**
   * Its tab is one width (10rem, the title truncated) rather than its
   * title's: a terminal's title changes with every command, and its
   * placeholder and starting tabs have other titles than it will.
   */
  fixedWidth?: (tab: T) => boolean
  /**
   * Its tab's menu has "Refresh" first: everything the tab shows is read
   * again, what its reads that timed out held back included. Its content,
   * while shown, is told (`refreshes` of its props) and reads again itself.
   * A tab not shown has no content mounted: this gives the tab as kept
   * without what it holds back, and `refreshUnshown` makes what it read
   * count as old, so its next showing reads everything.
   */
  refresh?: (tab: T) => T
  /** Refresh was chosen on a tab of this kind that isn't shown, in `sessionId`'s panel. */
  refreshUnshown?: (sessionId: string) => void
}

type Kinds = { [K in PanelTab["kind"]]: TabKind<Extract<PanelTab, { kind: K }>> }

const TAB_KINDS: Kinds = {
  preview: {
    Icon: PreviewTabIcon,
    title: (tab) => tab.origin.name,
    Content: PreviewTabContent,
    keepMounted: false,
  },
  attachments: {
    Icon: AttachmentsTabIcon,
    title: (_tab, t) => t("attachments.title"),
    Content: AttachmentsTabContent,
    keepMounted: false,
  },
  new: {
    Icon: NewTabIcon,
    // Waiting for its terminal, it is that terminal's tab already.
    title: (tab, t) => t(tab.terminalRequest ? "tabPanel.terminal" : "tabPanel.newTab"),
    Content: NewTabContent,
    keepMounted: false,
    fixedWidth: (tab) => tab.terminalRequest !== undefined,
    // A terminal still being created for it is closed once it is.
    closed: (tab) => {
      if (tab.terminalRequest) abandonTerminalRequest(tab.terminalRequest)
    },
  },
  files: {
    Icon: FilesTabIcon,
    title: (_tab, t) => t("tabPanel.files"),
    Content: FilesTabContent,
    keepMounted: false,
    refresh: (tab) => ({ ...tab, tree: boundTree({ ...tab.tree, timedOut: [] }) }),
    // Its next showing reads the tree again and searches again.
    refreshUnshown: (sessionId) => {
      markFilesChanged(sessionId)
      dropSearch(sessionId)
    },
  },
  file: {
    Icon: FileTabIcon,
    title: (tab) => fileName(tab.path),
    Content: FileTabContent,
    keepMounted: false,
    refresh: ({ timedOut: _held, ...tab }) => tab,
    refreshUnshown: markFilesChanged,
  },
  // What changed in the session's repository, and a changed file's diff on a side.
  changes: {
    Icon: ChangesTabIcon,
    title: (_tab, t) => t("changes.title"),
    Content: ChangesTabContent,
    keepMounted: false,
    refresh: (tab) => tab,
    // Its next showing reads the status again.
    refreshUnshown: markFilesChanged,
  },
  diff: {
    Icon: DiffTabIcon,
    title: (tab, t) => t(tab.side === "staged" ? "changes.diff.titleStaged" : "changes.diff.titleUnstaged", { name: fileName(tab.path) }),
    Content: DiffTabContent,
    keepMounted: false,
    refresh: (tab) => tab,
    refreshUnshown: markFilesChanged,
  },
  // The project's pages: the same content as the page's, where the tab's place says.
  ledger: {
    Icon: ProjectTabIcon,
    title: (tab, t) => t(PROJECT_TAB_TITLES[tab.kind]),
    Content: ProjectTabContent,
    keepMounted: false,
  },
  issues: {
    Icon: ProjectTabIcon,
    title: (tab, t) => t(PROJECT_TAB_TITLES[tab.kind]),
    Content: ProjectTabContent,
    keepMounted: false,
  },
  memory: {
    Icon: ProjectTabIcon,
    title: (tab, t) => t(PROJECT_TAB_TITLES[tab.kind]),
    Content: ProjectTabContent,
    keepMounted: false,
  },
  pending: {
    Icon: PendingTabIcon,
    title: (_tab, t) => t("common.loading"),
    Content: PendingTabContent,
    keepMounted: false,
    fixedWidth: () => true,
  },
  terminal: {
    Icon: TerminalTabIcon,
    title: (tab, t) => terminalTitle(tab.terminal, t("tabPanel.terminal")),
    Content: TerminalTabContent,
    // Its xterm instance must not be torn down while another tab shows.
    keepMounted: true,
    fixedWidth: () => true,
    // CloseTerminal, asking first while a program runs; it closes there.
    confirmClose: (tab) => closeTerminalTab(tab.terminal.terminalId, terminalTitle(tab.terminal, "")),
    confirmCloseMany: async (tabs) => {
      const { closed, proceed } = await closeTerminalTabs(
        tabs.map((tab) => ({ terminalId: tab.terminal.terminalId, title: terminalTitle(tab.terminal, "") })),
      )
      return { closed: closed.map(terminalTabId), proceed }
    },
  },
}

/** A tab's kind. */
export const kindOf = (tab: PanelTab): TabKind<PanelTab> => TAB_KINDS[tab.kind] as TabKind<PanelTab>

/**
 * Whether what a tab shows is of the session's location (its device and
 * folder): a terminal (starting, or not listed yet too), the Files tab, a
 * file's, the Changes tab, a diff's. Moving the new session page's draft
 * elsewhere closes them.
 */
export const usesLocation = (tab: PanelTab) =>
  tab.kind === "terminal" ||
  tab.kind === "pending" ||
  tab.kind === "files" ||
  tab.kind === "file" ||
  tab.kind === "changes" ||
  tab.kind === "diff" ||
  (tab.kind === "new" && tab.terminalRequest !== undefined)

export interface SuppliedTabs {
  tabs: readonly SuppliedTab[]
  /**
   * The source hasn't listed its tabs yet: an id of its own (`owns`) in the
   * row's order that it doesn't supply may still come, and holds its place
   * meanwhile. Once listed, such an id is gone for good.
   */
  loading: boolean
  /** Whether an id of the row's order is one of this source's. */
  owns: (id: string) => boolean
  /** Removes a tab the user closed from its source (it closed there already). */
  close: (tab: SuppliedTab) => void
  /** The supplied tab that takes a kept tab's place (a new tab's terminal, once created), or null. */
  replacement: (tab: StoredTab) => string | null
}

/** The tabs supplied for a session: its terminals, in creation order. */
export function useSuppliedTabs(sessionId: string | null): SuppliedTabs {
  // Terminals are there only where the page has a terminal session (a main
  // session's page, from its first render; the new session page's draft).
  const session = useTerminalSession()
  const active = sessionId !== null && session?.sessionId === sessionId
  const terminals = useSessionTerminals(active ? sessionId : null)
  const snapshot = useTerminals()
  const { creations, listed, unavailable } = snapshot
  const manager = useTerminalManager()
  // Not while the channel can't connect: the page goes on as with no terminals.
  const loading = active && !listed && !unavailable
  return useMemo(() => {
    const tabs = terminals.map((terminal): TerminalTab => ({ id: terminalTabId(terminal.terminalId), kind: "terminal", terminal }))
    return {
      tabs,
      loading,
      owns: isTerminalTabId,
      close: (tab) => {
        if (tab.kind === "terminal") manager.forget(tab.terminal.terminalId)
        // A placeholder's terminal is closed once it is listed, rather than coming back.
        else manager.closeWhenListed(terminalIdOf(tab.id))
      },
      replacement: (tab) => {
        if (tab.kind !== "new" || !tab.terminalRequest) return null
        const creation = creations.get(tab.terminalRequest)
        if (creation?.status !== "done") return null
        const id = terminalTabId(creation.terminalId)
        return tabs.some((t) => t.id === id) ? id : null
      },
    }
  }, [terminals, creations, manager, loading])
}
