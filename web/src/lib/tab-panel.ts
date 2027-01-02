// The state of a session page's tab panel: whether it is shown and
// whether the page is in the full view, the tabs this browser keeps for the
// session, the order of every tab in the row (tabs supplied from elsewhere,
// such as the server, included) and the selected one (in the full view,
// maybe the conversation's pinned tab). Kept per session in this browser
// (`localStorage`), for the sessions opened most recently. Pure functions:
// the panel component (`components/library/tab-panel.tsx`) holds the state
// and the kinds of tab (`components/library/tab-kinds.ts`) show it.

import type { LibraryRef, LibraryTarget } from "./library-refs"
import type { ProjectPageKind } from "./tree"
import { randomUuid } from "./uuid"

/** Where the panel's width is kept, as a share of the page: one for every session. */
export const PANEL_WIDTH_KEY = "circus.libraryPanelWidth"
export const DEFAULT_PANEL_SHARE = 0.4
export const MIN_PANEL_SHARE = 0.2
export const MAX_PANEL_SHARE = 0.75

/** Where each session's panel is kept. */
export const TAB_PANEL_STORAGE_KEY = "circus.tabPanel"
/** How many sessions' panels are kept; past it the least recently opened go. */
export const MAX_STORED_PANELS = 200

/**
 * What a preview shows of a reference (an attachment's names its session
 * and maybe a version), and where it came from.
 */
export interface PanelView {
  ref: LibraryRef
  /** A folder's directory shown (its top when empty or missing). */
  directory?: string
  /** The folder listing a file was opened from, or the attachment list, to go back to. */
  back?: PanelPlace
}

/** What a tab of previews shows: a reference, or the session's attachments. */
export type PanelPlace = PanelView | "attachments"

/**
 * What a Files tab keeps of its tree: the directories expanded (relative
 * paths, `""` never: the top is always open), what the links it listed but
 * couldn't tell (kind "link") turned out to be when pressed (`links`, by
 * path, in the order they were found out), the row that has the tree's
 * focus, and how far it is scrolled. Bounded (`MAX_EXPANDED`,
 * `MAX_LINKS`, `MAX_TREE_PATH`).
 */
export interface FilesTreeState {
  expanded: string[]
  links?: FilesTreeLink[]
  /**
   * The directories (and links) whose last read timed out, `""` the top
   * among them: no automatic read reads them again (see `use-session-files.ts`).
   */
  timedOut?: string[]
  active?: string
  scrollTop: number
  /**
   * A row to show (Show in Files), once: the tree scrolls to it and gives
   * it focus when it is there, or to the deepest row on the way it could
   * reach. Never kept: what the tree keeps goes through `boundTree`, which
   * leaves it out, and so does reading it back.
   */
  reveal?: string
  /** The tab's search (see `FilesSearchState`); absent until the first time it is turned on. */
  search?: FilesSearchState
}

/**
 * What a Files tab keeps of its search: whether it is on, what is typed
 * (at most `MAX_SEARCH_QUERY` characters), searched by name (`files`) or
 * in the files' contents (`content`, with its three options). The results
 * and which of them are collapsed aren't kept.
 */
export interface FilesSearchState {
  on: boolean
  query: string
  mode: "files" | "content"
  caseSensitive: boolean
  wholeWord: boolean
  regex: boolean
}

/** The longest query a Files tab keeps, in characters (as long as a contents search's pattern). */
export const MAX_SEARCH_QUERY = 1024

export const EMPTY_SEARCH: FilesSearchState = { on: false, query: "", mode: "files", caseSensitive: false, wholeWord: false, regex: false }

/** A search as it is kept: its query at most `MAX_SEARCH_QUERY` characters, on one line. */
export function boundSearch(search: FilesSearchState): FilesSearchState {
  return {
    on: search.on === true,
    query: [...search.query.replace(/[\r\n\0]/g, " ")].slice(0, MAX_SEARCH_QUERY).join(""),
    mode: search.mode === "content" ? "content" : "files",
    caseSensitive: search.caseSensitive === true,
    wholeWord: search.wholeWord === true,
    regex: search.regex === true,
  }
}

/** A link the tree found out: a directory, or a file. */
export interface FilesTreeLink {
  path: string
  kind: "directory" | "file"
}

/** How many expanded directories a Files tab keeps; past it the ones expanded longest ago go. */
export const MAX_EXPANDED = 200
/** How many links a Files tab keeps what it found out of; past it the ones found out longest ago go. */
export const MAX_LINKS = MAX_EXPANDED
/** The longest path a Files tab keeps (in UTF-16 code units). */
export const MAX_TREE_PATH = 1024
/** The longest path a file's tab keeps, in UTF-8 bytes: the longest the server takes. */
export const MAX_FILE_PATH_BYTES = 4096

export const EMPTY_TREE: FilesTreeState = { expanded: [], scrollTop: 0 }

/**
 * What a Changes tab keeps: its groups listed flat or as a tree by
 * directory (`layout`), what is collapsed (a group, `group:<group>`; a
 * directory of the tree, `dir:<group>:<path>`), the row that has the
 * list's focus (its key, see `components/changes/changes-model.ts`) and
 * how far it is scrolled. Bounded (`MAX_COLLAPSED`, `MAX_TREE_PATH`).
 */
export interface ChangesViewState {
  layout: "list" | "tree"
  collapsed: string[]
  active?: string
  scrollTop: number
}

export const EMPTY_CHANGES: ChangesViewState = { layout: "list", collapsed: [], scrollTop: 0 }

/** How many collapsed groups and directories a Changes tab keeps; past it the ones collapsed longest ago go. */
export const MAX_COLLAPSED = 200

/** Which two sides a diff's tab compares: the head against the index (`staged`), or the index against the working tree. */
export type DiffSide = "staged" | "unstaged"

/** How a diff's tab shows the two sides: side by side, or inline. */
export type DiffLayout = "split" | "inline"

/**
 * A tab this browser keeps. `wrap` (a tab that previews files): its text
 * previews wrap long lines; unset, they scroll sideways, as a new tab's do.
 */
export type StoredTab =
  /** A reference opened from a message or the composer; `origin` is what was pressed (and the title), `view` what it shows now. */
  | { id: string; kind: "preview"; origin: LibraryRef; view: PanelView; wrap?: boolean }
  /** The session's attachments, or a file opened from them. One at most. */
  | { id: string; kind: "attachments"; place: PanelPlace; wrap?: boolean }
  /**
   * A tab that offers what to open in it. `terminalRequest`: its
   * "Terminal" card was chosen (or a folder's "Open in terminal"), and
   * this is the CreateTerminal request (its client request id) the tab
   * waits for, so a reload finds the terminal it made.
   * `terminalDirectory`: where that terminal starts, a folder's path in
   * the Files tree; unset for the session's directory.
   */
  | { id: string; kind: "new"; terminalRequest?: string; terminalDirectory?: string }
  /** The session's working directory on its device, as a tree. One at most. */
  | { id: string; kind: "files"; tree: FilesTreeState }
  /**
   * A file on the session's device, read only: one of the working
   * directory by its relative path (as the tree has it), any other by its
   * absolute path (see `fileTabPath` in `api/session-files.ts`).
   * `sizeBytes`: its size as the tree listed it, shown until the file is
   * read. `goTo`: a line asked for (1-based), counted by `seq` so asking
   * for it again moves there again; not kept across a reload.
   */
  | { id: string; kind: "file"; path: string; sizeBytes?: number; wrap?: boolean; timedOut?: boolean; goTo?: FileLineRequest }
  /** What changed in the Git repository that holds the session's working directory. One at most. */
  | { id: string; kind: "changes"; view: ChangesViewState }
  /**
   * One changed file's diff on one side, by its path relative to the
   * repository's root: one tab per file and side. `layout`: the one the
   * user chose with the tab's switch; unset, it follows the tab's width.
   */
  | { id: string; kind: "diff"; path: string; side: DiffSide; layout?: DiffLayout; wrap?: boolean }
  /**
   * One of the project's pages (its Ledger, its issues, its memory), shown
   * in the tab: where it is (`place`), as the page keeps it in its address.
   * One of each kind at most. Needs no session: the new session page keeps
   * it without a draft (see `needsDraft`).
   */
  | ProjectStoredTab

/** A tab of one of the project's pages, one member per kind. */
type ProjectStoredTab = { [K in ProjectTabKind]: { id: string; kind: K; place: ProjectPlace; view?: ProjectView } }[ProjectTabKind]

/** The kinds of tab that show one of the project's pages. */
export const PROJECT_TAB_KINDS = ["ledger", "issues", "memory"] as const satisfies readonly ProjectPageKind[]
export type ProjectTabKind = ProjectPageKind

export const isProjectTabKind = (kind: string): kind is ProjectTabKind => (PROJECT_TAB_KINDS as readonly string[]).includes(kind)

/**
 * Where a project page's tab is: what its page's address has after the
 * kind's own (`/p/<project>/ledger`), its path and query (`/D12?view=history`,
 * `?state=closed`, `""` for the list), and what the page keeps in the
 * history entry that is used going back (`state`).
 */
export interface ProjectPlace {
  path: string
  state?: ProjectPlaceState
}

/** What a project page keeps in its history entry: the decision a list shows again, the issue list's query. */
export interface ProjectPlaceState {
  focusDecision?: number
  issueListSearch?: string
}

/**
 * What a project page's tab keeps of how it was left, as a Files tab keeps
 * its scroll: how far each part that scrolls is scrolled (`scroll`, by
 * `PROJECT_SCROLLERS`), and what the Ledger's tree is filtered by.
 */
export interface ProjectView {
  scroll?: Partial<Record<ProjectScroller, number>>
  filter?: string
}

/** The parts of a project page that scroll: the Ledger's tree and its decision, the page itself (issues, memory). */
export const PROJECT_SCROLLERS = ["tree", "detail", "page"] as const
export type ProjectScroller = (typeof PROJECT_SCROLLERS)[number]

/** The longest filter a project page's tab keeps, in characters (as a Files tab's query). */
export const MAX_VIEW_FILTER = 1024

/** The kinds of tab a panel has one of at most. */
const ONE_PER_PANEL: readonly string[] = ["ledger", "issues", "memory", "attachments", "files", "changes"]

/**
 * The tabs with at most one of each kind that has one at most (the first
 * of it stays), and which of them took the place of each left out.
 */
function onePerKind(tabs: readonly StoredTab[]): { tabs: StoredTab[]; replaced: Map<string, string> } {
  const first = new Map<string, string>()
  const replaced = new Map<string, string>()
  const kept: StoredTab[] = []
  for (const tab of tabs) {
    const there = ONE_PER_PANEL.includes(tab.kind) ? first.get(tab.kind) : undefined
    if (there !== undefined) {
      replaced.set(tab.id, there)
      continue
    }
    if (ONE_PER_PANEL.includes(tab.kind)) first.set(tab.kind, tab.id)
    kept.push(tab)
  }
  return { tabs: kept, replaced }
}

/** The longest place a project page's tab keeps, in UTF-16 code units. */
export const MAX_PLACE = 2048

/**
 * Whether a tab needs the session (on the new session page, its draft): a
 * project page's tab doesn't, every other kind does.
 */
export const needsDraft = (tab: RowTab) => !isProjectTabKind(tab.kind)

/** A line of a file's tab asked for: 1-based, and how many times a line was asked for in the tab. */
export interface FileLineRequest {
  line: number
  seq: number
  /**
   * The tab has done what the request asks (shown the line, or said it is
   * past what is shown): selecting the tab again neither moves there nor
   * switches Markdown to its source again. The mark stays.
   */
  handled?: true
}

/** Any tab of the row: kept here, or supplied from elsewhere. */
export interface RowTab {
  id: string
  kind: string
}

export interface TabPanelState {
  shown: boolean
  /**
   * The full view: the tab row spans the page, the conversation is a
   * pinned tab at its start, and a floating composer lies over the other
   * tabs. Not on a phone, where a stored full view shows the sheet.
   */
  fullView: boolean
  /** The tabs this browser keeps, in no particular order. */
  tabs: StoredTab[]
  /** The ids of the row's tabs in order, supplied ones included. */
  order: string[]
  /** The selected tab's id; `CONVERSATION_TAB` only in the full view. */
  selected: string | null
  /** While the conversation is selected: the tab selected before it, which leaving the full view selects. */
  lastTab?: string
  /** The full view's floating composer is put away, a button in the page's corner. */
  composerAway?: boolean
  /**
   * Showing the panel doesn't collapse the sidebar on this session's page:
   * the user opened the sidebar while the panel had collapsed it.
   */
  keepSidebar?: boolean
}

export const EMPTY_PANEL: TabPanelState = { shown: false, fullView: false, tabs: [], order: [], selected: null }

/** The conversation's pinned tab in the full view: selected, the session's page shows under the row. */
export const CONVERSATION_TAB = "conversation"


const newId = (kind: string) => `${kind}-${randomUuid().slice(0, 8)}`

/**
 * The row: the tabs in their order, kept and supplied together; a supplied
 * tab the order doesn't name yet goes at the end, a kept one too (as a
 * repair). Gone ones drop out.
 */
export function rowOf<T extends RowTab>(state: TabPanelState, supplied: readonly T[]): (StoredTab | T)[] {
  const byId = new Map<string, StoredTab | T>()
  for (const tab of state.tabs) byId.set(tab.id, tab)
  for (const tab of supplied) if (!byId.has(tab.id)) byId.set(tab.id, tab)
  const row: (StoredTab | T)[] = []
  for (const id of state.order) {
    const tab = byId.get(id)
    if (tab) {
      row.push(tab)
      byId.delete(id)
    }
  }
  return [...row, ...byId.values()]
}

/**
 * Names every tab of the row in the order, so that a tab opened later goes
 * after a supplied one that showed up before it. Ids the row lacks stay (a
 * supplied list still loading keeps its tabs' places).
 */
export function adoptRow(state: TabPanelState, row: readonly RowTab[]): TabPanelState {
  const missing = row.filter((tab) => !state.order.includes(tab.id)).map((tab) => tab.id)
  return missing.length === 0 ? state : { ...state, order: [...state.order, ...missing] }
}

/**
 * The selected tab of a row: the state's, or the last one when that is
 * gone. The conversation while it is selected in the full view (`fullView`:
 * whether the page shows it, not on a phone); out of it, the tab selected
 * before the conversation, or the first when that one is gone (as leaving
 * the full view selects).
 */
export function selectedOf(state: TabPanelState, row: readonly RowTab[], fullView = state.fullView): string | null {
  if (state.selected === CONVERSATION_TAB) {
    if (fullView) return CONVERSATION_TAB
    return row.some((tab) => tab.id === state.lastTab) ? state.lastTab! : (row[0]?.id ?? null)
  }
  return row.some((tab) => tab.id === state.selected) ? state.selected : (row.at(-1)?.id ?? null)
}

/** The same reference: the same target. Its name doesn't count, its version does (a version and the latest are two). */
const sameOrigin = (a: LibraryTarget, b: LibraryTarget) =>
  a.itemId === b.itemId && a.path === b.path && (a.sessionId ?? "") === (b.sessionId ?? "") && a.version === b.version

/** Only what names the target. */
const targetOf = ({ itemId, path, sessionId, version }: LibraryTarget): LibraryTarget => ({
  itemId,
  ...(path === undefined ? {} : { path }),
  ...(sessionId === undefined ? {} : { sessionId }),
  ...(version === undefined ? {} : { version }),
})

/** The tab that pressing `ref` selects, if it has one. */
export const previewTabOf = (state: TabPanelState, ref: LibraryTarget) =>
  state.tabs.find((tab) => tab.kind === "preview" && sameOrigin(tab.origin, ref))

/** Adds a kept tab at the row's end and selects it. */
function append(state: TabPanelState, tab: StoredTab): TabPanelState {
  return { ...state, shown: true, tabs: [...state.tabs, tab], order: [...state.order, tab.id], selected: tab.id }
}

/** Shows `ref`: selects its tab, or opens one at the end. */
export function openPreview(state: TabPanelState, ref: LibraryRef): TabPanelState {
  const existing = previewTabOf(state, ref)
  if (existing) return { ...state, shown: true, selected: existing.id }
  return append(state, { id: newId("preview"), kind: "preview", origin: { ...targetOf(ref), name: ref.name }, view: { ref } })
}

/** Shows the session's files: selects their tab as it is, or opens one at the end. */
export function openFiles(state: TabPanelState): TabPanelState {
  const existing = state.tabs.find((tab) => tab.kind === "files")
  if (existing) return { ...state, shown: true, selected: existing.id }
  return append(state, { id: newId("files"), kind: "files", tree: EMPTY_TREE })
}

/**
 * Shows a file on the session's device (`path` as a file's tab keeps it):
 * selects its tab, or opens one at the end. `sizeBytes`: its size as
 * listed. `line`: a 1-based line to show and mark (the tab already open
 * moves to it).
 */
export function openSessionFile(state: TabPanelState, path: string, sizeBytes?: number, line?: number): TabPanelState {
  // Only a path this browser keeps (any the server accepts), so the tab is there after a reload too.
  if (!isFilePath(path)) return state
  const asked = line !== undefined && Number.isSafeInteger(line) && line >= 1 ? line : undefined
  const existing = state.tabs.find((tab) => tab.kind === "file" && tab.path === path)
  // Pressed again: a file whose last read timed out is read again (as it is selected).
  if (existing) {
    const next = { ...setFileTimedOut(state, existing.id, false), shown: true, selected: existing.id }
    if (asked === undefined) return next
    return {
      ...next,
      // Asked again (the same line too): a new request, not handled yet.
      tabs: next.tabs.map((tab) => (tab.id === existing.id && tab.kind === "file" ? { ...tab, goTo: { line: asked, seq: (tab.goTo?.seq ?? 0) + 1 } } : tab)),
    }
  }
  return append(state, {
    id: newId("file"),
    kind: "file",
    path,
    ...(sizeBytes === undefined ? {} : { sizeBytes }),
    ...(asked === undefined ? {} : { goTo: { line: asked, seq: 1 } }),
  })
}

/** Shows what changed in the session's repository: selects its tab as it is, or opens one at the end. */
export function openChanges(state: TabPanelState): TabPanelState {
  const existing = state.tabs.find((tab) => tab.kind === "changes")
  if (existing) return { ...state, shown: true, selected: existing.id }
  return append(state, { id: newId("changes"), kind: "changes", view: EMPTY_CHANGES })
}

/**
 * Turns a new tab into the session's changes; where they already have a
 * tab, that one is selected and the new tab goes.
 */
export function chooseChanges(state: TabPanelState, id: string): TabPanelState {
  const existing = state.tabs.find((tab) => tab.kind === "changes")
  if (existing) return { ...withoutTab(state, id), shown: true, selected: existing.id }
  return {
    ...state,
    shown: true,
    tabs: state.tabs.map((tab) => (tab.id === id ? { id, kind: "changes", view: EMPTY_CHANGES } : tab)),
    selected: id,
  }
}

/** A Changes tab's view as it is kept: within its bounds. */
export function boundChangesView(view: ChangesViewState): ChangesViewState {
  const collapsed = [...new Set(view.collapsed.filter((key) => typeof key === "string" && key.length <= MAX_TREE_PATH + 32))].slice(-MAX_COLLAPSED)
  const active = typeof view.active === "string" && view.active.length <= MAX_TREE_PATH + 32 ? view.active : undefined
  const scrollTop = Number.isFinite(view.scrollTop) && view.scrollTop > 0 ? Math.round(view.scrollTop) : 0
  return { layout: view.layout === "tree" ? "tree" : "list", collapsed, ...(active === undefined ? {} : { active }), scrollTop }
}

/** Keeps what a Changes tab shows now. */
export function setChangesView(state: TabPanelState, id: string, view: ChangesViewState): TabPanelState {
  return {
    ...state,
    tabs: state.tabs.map((tab) => (tab.id === id && tab.kind === "changes" ? { ...tab, view: boundChangesView(view) } : tab)),
  }
}

/**
 * Shows a changed file's diff on one side (`path` relative to the
 * repository's root): selects its tab, or opens one at the end.
 */
export function openDiff(state: TabPanelState, path: string, side: DiffSide): TabPanelState {
  if (!isRepositoryPath(path) || (side !== "staged" && side !== "unstaged")) return state
  const existing = state.tabs.find((tab) => tab.kind === "diff" && tab.path === path && tab.side === side)
  if (existing) return { ...state, shown: true, selected: existing.id }
  return append(state, { id: newId("diff"), kind: "diff", path, side })
}

/** Keeps the layout the user chose for a diff's tab. */
export function setDiffLayout(state: TabPanelState, id: string, layout: DiffLayout): TabPanelState {
  return {
    ...state,
    tabs: state.tabs.map((tab) => (tab.id === id && tab.kind === "diff" ? { ...tab, layout } : tab)),
  }
}

/**
 * Shows a file of the working directory (its relative path) in the
 * session's Files tab: selects the tab, or opens one at the end; every
 * directory on the way is expanded (read again by the user's wish, though
 * its last read timed out), the file is the tree's current row, and the
 * tree is to show it (`reveal`).
 */
export function showInFiles(state: TabPanelState, path: string): TabPanelState {
  if (path === "" || path.startsWith("/")) return state
  const parts = path.split("/")
  const onTheWay = parts.slice(0, -1).map((_, i) => parts.slice(0, i + 1).join("/"))
  const existing = state.tabs.find((tab) => tab.kind === "files")
  const tree = existing?.tree ?? EMPTY_TREE
  const ways = new Set(onTheWay)
  const next: FilesTreeState = {
    ...boundTree({
      ...tree,
      // The way last, so the bound keeps it.
      expanded: [...tree.expanded.filter((dir) => !ways.has(dir)), ...onTheWay],
      timedOut: (tree.timedOut ?? []).filter((dir) => dir !== "" && !ways.has(dir)),
      active: path,
      // Search off: the tree, where the row shows, takes the search results' place.
      ...(tree.search ? { search: { ...tree.search, on: false } } : {}),
    }),
    reveal: path,
  }
  if (!existing) return append(state, { id: newId("files"), kind: "files", tree: next })
  return {
    ...state,
    shown: true,
    selected: existing.id,
    tabs: state.tabs.map((tab) => (tab.id === existing.id ? { ...existing, tree: next } : tab)),
  }
}

/** A Files tab's tree as it is kept: within its bounds. */
export function boundTree(tree: FilesTreeState): FilesTreeState {
  const expanded = [...new Set(tree.expanded.filter(isTreePath).filter((path) => path !== ""))].slice(-MAX_EXPANDED)
  // The last word on a path counts, in its place.
  const byPath = new Map<string, FilesTreeLink["kind"]>()
  for (const link of tree.links ?? []) {
    if (!isTreePath(link.path) || link.path === "" || (link.kind !== "directory" && link.kind !== "file")) continue
    byPath.delete(link.path)
    byPath.set(link.path, link.kind)
  }
  const links = [...byPath].map(([path, kind]) => ({ path, kind })).slice(-MAX_LINKS)
  const timedOut = [...new Set((tree.timedOut ?? []).filter(isTreePath))].slice(-MAX_EXPANDED)
  const active = tree.active !== undefined && isTreePath(tree.active) ? tree.active : undefined
  const scrollTop = Number.isFinite(tree.scrollTop) && tree.scrollTop > 0 ? Math.round(tree.scrollTop) : 0
  return {
    expanded,
    ...(links.length > 0 ? { links } : {}),
    ...(timedOut.length > 0 ? { timedOut } : {}),
    ...(active === undefined ? {} : { active }),
    scrollTop,
    ...(tree.search === undefined ? {} : { search: boundSearch(tree.search) }),
  }
}

/** Keeps what a Files tab's tree shows now. */
export function setTree(state: TabPanelState, id: string, tree: FilesTreeState): TabPanelState {
  return {
    ...state,
    tabs: state.tabs.map((tab) => (tab.id === id && tab.kind === "files" ? { ...tab, tree: boundTree(tree) } : tab)),
  }
}

/** Notes that a file's tab has done what its line request `seq` asks (see `FileLineRequest`). */
export function setLineHandled(state: TabPanelState, id: string, seq: number): TabPanelState {
  return {
    ...state,
    tabs: state.tabs.map((tab) =>
      tab.id === id && tab.kind === "file" && tab.goTo && tab.goTo.seq === seq && !tab.goTo.handled ? { ...tab, goTo: { ...tab.goTo, handled: true } } : tab,
    ),
  }
}

/** Keeps whether a file's last read timed out (then no automatic read reads it again); kept only when it did. */
export function setFileTimedOut(state: TabPanelState, id: string, timedOut: boolean): TabPanelState {
  return {
    ...state,
    tabs: state.tabs.map((tab) => {
      if (tab.id !== id || tab.kind !== "file" || (tab.timedOut === true) === timedOut) return tab
      const { timedOut: _was, ...rest } = tab
      return timedOut ? { ...rest, timedOut: true } : rest
    }),
  }
}

/** Whether a tab's text previews wrap long lines. */
export const wrapOf = (tab: { wrap?: boolean }) => tab.wrap === true

/** Makes a tab's text previews wrap long lines, or scroll sideways (kept only when they wrap). */
export function setWrap(state: TabPanelState, id: string, wrap: boolean): TabPanelState {
  return {
    ...state,
    tabs: state.tabs.map((tab) => {
      if (tab.id !== id || (tab.kind !== "preview" && tab.kind !== "attachments" && tab.kind !== "file" && tab.kind !== "diff")) return tab
      const { wrap: _was, ...rest } = tab
      return wrap ? { ...rest, wrap: true } : rest
    }),
  }
}

export function openNewTab(state: TabPanelState): TabPanelState {
  return append(state, { id: newId("new"), kind: "new" })
}

/**
 * Opens a tab at the end that waits for the terminal `request` creates, as
 * a new tab's "Terminal" card makes one; `directory` (a path in the Files
 * tree, `""` for the working directory): where it starts.
 */
export function openTerminalTab(state: TabPanelState, request: string, directory: string): TabPanelState {
  if (!TERMINAL_REQUEST.test(request)) return state
  const where = directory !== "" && isTreePath(directory) ? { terminalDirectory: directory } : {}
  return append(state, { id: newId("new"), kind: "new", terminalRequest: request, ...where })
}

/**
 * Shows the session's attachments: selects their tab, back at their list
 * (where a file opened from them showed), or opens one at the end.
 */
export function openAttachments(state: TabPanelState): TabPanelState {
  const existing = state.tabs.find((tab) => tab.kind === "attachments")
  if (existing) return { ...navigate(state, existing.id, "attachments"), shown: true, selected: existing.id }
  return append(state, { id: newId("attachments"), kind: "attachments", place: "attachments" })
}

/**
 * Turns a new tab into the attachments; where they already have a tab,
 * that one is selected and the new tab goes.
 */
export function chooseAttachments(state: TabPanelState, id: string): TabPanelState {
  const existing = state.tabs.find((tab) => tab.kind === "attachments")
  if (existing) return { ...withoutTab(state, id), shown: true, selected: existing.id }
  return {
    ...state,
    shown: true,
    tabs: state.tabs.map((tab) => (tab.id === id ? { id, kind: "attachments", place: "attachments" } : tab)),
    selected: id,
  }
}

/**
 * Shows one of the project's pages in its tab: selects the tab (`place`:
 * moved there), or opens one at the end (at `place`, else the page's list).
 */
export function openProjectTab(state: TabPanelState, kind: ProjectTabKind, place?: ProjectPlace): TabPanelState {
  const existing = state.tabs.find((tab) => tab.kind === kind)
  if (existing) {
    const moved = place === undefined ? state : setProjectPlace(state, existing.id, place)
    return { ...moved, shown: true, selected: existing.id }
  }
  return append(state, { id: newId(kind), kind, place: boundPlace(place ?? { path: "" }) })
}

/**
 * Turns a new tab into one of the project's pages; where that page has a
 * tab already, that one is selected as it is and the new tab goes.
 */
export function chooseProjectTab(state: TabPanelState, id: string, kind: ProjectTabKind): TabPanelState {
  const existing = state.tabs.find((tab) => tab.kind === kind)
  if (existing) return { ...withoutTab(state, id), shown: true, selected: existing.id }
  return {
    ...state,
    shown: true,
    tabs: state.tabs.map((tab) => (tab.id === id ? { id, kind, place: { path: "" } } : tab)),
    selected: id,
  }
}

/** Where a project page's tab is now (its page's own navigation, inside the tab). */
export function setProjectPlace(state: TabPanelState, id: string, place: ProjectPlace): TabPanelState {
  const bound = boundPlace(place)
  return {
    ...state,
    tabs: state.tabs.map((tab) => (tab.id === id && (tab.kind === "ledger" || tab.kind === "issues" || tab.kind === "memory") ? { ...tab, place: bound } : tab)),
  }
}

/** Keeps how a project page's tab was left (`view`: what changed of it). */
export function setProjectView(state: TabPanelState, id: string, view: ProjectView): TabPanelState {
  return {
    ...state,
    tabs: state.tabs.map((tab) => {
      if (tab.id !== id || !(tab.kind === "ledger" || tab.kind === "issues" || tab.kind === "memory")) return tab
      const next = boundView({ ...tab.view, ...view, scroll: { ...tab.view?.scroll, ...view.scroll } })
      const { view: _was, ...rest } = tab
      return next === undefined ? rest : { ...rest, view: next }
    }),
  }
}

/** A view as a tab keeps it: the scrolls it knows, whole and past the top, and a filter on one line, not too long; none when empty. */
export function boundView(view: ProjectView | undefined): ProjectView | undefined {
  const scroll: Partial<Record<ProjectScroller, number>> = {}
  for (const key of PROJECT_SCROLLERS) {
    const top = view?.scroll?.[key]
    if (typeof top === "number" && Number.isFinite(top) && top > 0) scroll[key] = Math.round(top)
  }
  const filter = typeof view?.filter === "string" ? [...view.filter.replace(/[\r\n\0]/g, " ")].slice(0, MAX_VIEW_FILTER).join("") : ""
  const bound: ProjectView = { ...(Object.keys(scroll).length > 0 ? { scroll } : {}), ...(filter !== "" ? { filter } : {}) }
  return Object.keys(bound).length > 0 ? bound : undefined
}

/** A place as a tab keeps it: a path of the page's own (or none, past `MAX_PLACE`), and only the state it knows. */
export function boundPlace(place: ProjectPlace): ProjectPlace {
  const path = isPlacePath(place.path) ? place.path : ""
  const focus = place.state?.focusDecision
  const search = place.state?.issueListSearch
  const state: ProjectPlaceState = {
    ...(typeof focus === "number" && Number.isSafeInteger(focus) && focus >= 0 ? { focusDecision: focus } : {}),
    ...(typeof search === "string" && search.length <= MAX_PLACE && (search === "" || search.startsWith("?")) ? { issueListSearch: search } : {}),
  }
  return Object.keys(state).length > 0 ? { path, state } : { path }
}

/** A path after a page's own: empty, or a path or a query of it, not too long. */
const isPlacePath = (value: unknown): value is string =>
  typeof value === "string" && value.length <= MAX_PLACE && (value === "" || value.startsWith("/") || value.startsWith("?")) && !value.startsWith("//")

/**
 * The new session page's panel once its draft is gone (its last tab that
 * needed it closed, or it was deleted elsewhere): only the tabs that need
 * no draft stay, in the page's memory; the selection stays when its tab
 * does, else the last of them (or the page itself).
 */
export function withoutDraft(state: TabPanelState): TabPanelState {
  const tabs = state.tabs.filter((tab) => !needsDraft(tab))
  if (tabs.length === 0) return EMPTY_PANEL
  const order = state.order.filter((id) => tabs.some((tab) => tab.id === id))
  const selected =
    state.selected === CONVERSATION_TAB || tabs.some((tab) => tab.id === state.selected) ? state.selected : (order.at(-1) ?? null)
  const { lastTab, ...rest } = state
  return {
    ...rest,
    tabs,
    order,
    selected,
    ...(selected === CONVERSATION_TAB && lastTab !== undefined && tabs.some((tab) => tab.id === lastTab) ? { lastTab } : {}),
  }
}

/**
 * Turns a new tab into the session's files; where they already have a tab,
 * that one is selected and the new tab goes.
 */
export function chooseFiles(state: TabPanelState, id: string): TabPanelState {
  const existing = state.tabs.find((tab) => tab.kind === "files")
  if (existing) return { ...withoutTab(state, id), shown: true, selected: existing.id }
  return {
    ...state,
    shown: true,
    tabs: state.tabs.map((tab) => (tab.id === id ? { id, kind: "files", tree: EMPTY_TREE } : tab)),
    selected: id,
  }
}

/** Makes a new tab wait for the terminal that `request` creates. */
export function chooseTerminal(state: TabPanelState, id: string, request: string): TabPanelState {
  return {
    ...state,
    shown: true,
    tabs: state.tabs.map((tab) => (tab.id === id && tab.kind === "new" ? { ...tab, terminalRequest: request } : tab)),
    selected: id,
  }
}

/**
 * A kept tab gives its place to a supplied one (a new tab to the terminal
 * it created): the supplied tab stands where it stood, selected if it was.
 */
export function replaceTab(state: TabPanelState, row: readonly RowTab[], keptId: string, suppliedId: string): TabPanelState {
  const order = adoptRow(state, row).order.filter((id) => id !== suppliedId)
  const at = order.indexOf(keptId)
  if (at >= 0) order[at] = suppliedId
  else order.push(suppliedId)
  return {
    ...state,
    tabs: state.tabs.filter((tab) => tab.id !== keptId),
    order,
    selected: selectedOf(state, row) === keptId ? suppliedId : state.selected,
    ...(state.lastTab === keptId ? { lastTab: suppliedId } : {}),
  }
}

/** What a kept tab shows now (a preview's or the attachments' own navigation). */
export function navigate(state: TabPanelState, id: string, place: PanelPlace): TabPanelState {
  return {
    ...state,
    tabs: state.tabs.map((tab) => {
      if (tab.id !== id) return tab
      if (tab.kind === "attachments") return { ...tab, place }
      if (tab.kind === "preview" && place !== "attachments") return { ...tab, view: place }
      return tab
    }),
  }
}

export function select(state: TabPanelState, id: string): TabPanelState {
  const { lastTab: _lastTab, ...rest } = state
  return { ...rest, shown: true, selected: id }
}

/** Selects the conversation's pinned tab (the full view only), keeping which tab was selected before it. */
export function selectConversation(state: TabPanelState, row: readonly RowTab[]): TabPanelState {
  if (!state.fullView || state.selected === CONVERSATION_TAB) return state
  const before = selectedOf(state, row)
  const { lastTab: _lastTab, ...rest } = state
  return { ...rest, selected: CONVERSATION_TAB, ...(before === null ? {} : { lastTab: before }) }
}

/** Enters the full view, keeping the selected tab. */
export const enterFullView = (state: TabPanelState): TabPanelState => ({ ...state, shown: true, fullView: true })

/**
 * Leaves the full view for the panel beside the conversation. With the
 * conversation selected, the panel selects the tab selected before it, or
 * the first, or a new tab when there is none.
 */
export function leaveFullView(state: TabPanelState, row: readonly RowTab[]): TabPanelState {
  const { lastTab, ...rest } = state
  const left: TabPanelState = { ...rest, fullView: false, shown: true }
  if (state.selected !== CONVERSATION_TAB) return left
  if (row.length === 0) return openNewTab({ ...left, selected: null })
  const back = row.some((tab) => tab.id === lastTab) ? lastTab! : row[0]!.id
  return { ...left, selected: back }
}

/**
 * Which page a panel is on: a session's, or a project's new session page
 * (its draft's panel, see docs/design/full-view.md). The new session page's
 * panel is the full view's without a way out: its pinned tab is the page
 * itself, its row shows only while it has tabs.
 */
export type PanelForm = "session" | "new"

/** A panel on the new session page: always the full view's (its state reads so; only the row's showing depends on its tabs). */
export const asNewForm = (state: TabPanelState): TabPanelState =>
  state.fullView ? state : { ...state, fullView: true, selected: state.selected ?? CONVERSATION_TAB }

/**
 * The new session page's panel once its first message made the draft a
 * session: the session's full view as it was, the pinned tab the
 * conversation, selected or not as it was. With no tabs, the session's
 * page as it opens.
 */
export function promoteNewForm(state: TabPanelState, row: readonly RowTab[]): TabPanelState {
  if (row.length === 0) {
    const { lastTab: _lastTab, ...rest } = state
    return { ...rest, shown: false, fullView: false, selected: null }
  }
  // Shown as it was: on a phone, where the full view is the sheet, the sheet stays as the user left it.
  return { ...state, fullView: true }
}

/**
 * Two panels in one: the kept tabs of `kept` (the panel this browser keeps
 * for a session) with those `shown` has opened since (the new session
 * page's before its draft was known), the ones of `shown` after; the
 * selection is `shown`'s.
 */
export function mergePanels(kept: TabPanelState, shown: TabPanelState): TabPanelState {
  // A kind that has one tab at most keeps the kept one: the one shown goes (its selection to the kept one).
  const { tabs, replaced } = onePerKind([...kept.tabs, ...shown.tabs.filter((tab) => !kept.tabs.some((other) => other.id === tab.id))])
  const order = [...kept.order, ...shown.order.filter((id) => !kept.order.includes(id) && !replaced.has(id))]
  const selected = shown.selected === null ? kept.selected : (replaced.get(shown.selected) ?? shown.selected)
  return {
    ...kept,
    shown: kept.shown || shown.shown,
    tabs,
    order,
    selected,
    // The sidebar kept open beside the page before the draft stays so with it.
    ...(kept.keepSidebar || shown.keepSidebar ? { keepSidebar: true } : {}),
  }
}

/** Puts the full view's floating composer away into the page's corner, or takes it back out. */
export function setComposerAway(state: TabPanelState, away: boolean): TabPanelState {
  if ((state.composerAway === true) === away) return state
  const { composerAway: _away, ...rest } = state
  return away ? { ...rest, composerAway: true } : rest
}

function withoutTab(state: TabPanelState, id: string): TabPanelState {
  return { ...state, tabs: state.tabs.filter((tab) => tab.id !== id), order: state.order.filter((tabId) => tabId !== id) }
}

/**
 * Closes a tab of `row` (a supplied one goes from the order; its source
 * removes it). The next tab is selected, else the one before; closing the
 * last one hides the panel.
 */
export function closeTab(state: TabPanelState, row: readonly RowTab[], id: string): TabPanelState {
  const index = row.findIndex((tab) => tab.id === id)
  const rest = row.filter((tab) => tab.id !== id)
  const next = withoutTab(state, id)
  const selected = selectedOf(state, row)
  // The full view keeps its pinned conversation: closing the last tab selects it.
  if (rest.length === 0) return state.fullView ? { ...next, selected: CONVERSATION_TAB } : { ...next, shown: false, selected: null }
  if (selected !== id) return { ...next, selected }
  return { ...next, selected: (rest[index] ?? rest[index - 1])!.id }
}

/**
 * Closes several tabs of `row` at once (a tab's menu: the others, those to
 * its right, all). After it, `select` is selected when it is still there;
 * otherwise the selected tab stays selected, or when it closed, `fallback`
 * is, else the tab closing it alone would send the selection to (the next
 * one left, else the one before). Closing every tab hides the panel.
 */
export function closeTabs(
  state: TabPanelState,
  row: readonly RowTab[],
  ids: readonly string[],
  { select: chosenId, fallback }: { select?: string; fallback?: string } = {},
): TabPanelState {
  const closing = new Set(ids)
  const rest = row.filter((tab) => !closing.has(tab.id))
  let next = state
  for (const id of closing) next = withoutTab(next, id)
  // The pinned conversation of the full view never closes: it stays, selected once nothing else is left.
  if (rest.length === 0) return state.fullView ? { ...next, selected: CONVERSATION_TAB } : { ...next, shown: false, selected: null }
  const left = (id: string | undefined) =>
    id !== undefined && ((id === CONVERSATION_TAB && state.fullView) || rest.some((tab) => tab.id === id))
  const before = selectedOf(state, row) ?? undefined
  const chosen = [chosenId, before, fallback].find(left)
  if (chosen !== undefined) return { ...next, selected: chosen }
  const at = row.findIndex((tab) => tab.id === before)
  const after = row.slice(at + 1).find((tab) => !closing.has(tab.id))
  const earlier = row.slice(0, Math.max(0, at)).findLast((tab) => !closing.has(tab.id))
  return { ...next, selected: (after ?? earlier ?? rest[0])!.id }
}

/**
 * Forgets supplied tabs whose source no longer has them (a terminal that
 * ended): each leaves the order as a closed tab does, so the selection
 * moves to the next tab, and the panel hides with the last. `row` is the
 * row with them still in it.
 */
export function forgetSupplied(state: TabPanelState, row: readonly RowTab[], ids: readonly string[]): TabPanelState {
  let next = state
  let rest = [...row]
  for (const id of ids) {
    if (rest.some((tab) => tab.id === id)) {
      next = closeTab(next, rest, id)
      rest = rest.filter((tab) => tab.id !== id)
    } else {
      next = { ...next, order: next.order.filter((other) => other !== id) }
    }
  }
  return next
}

/** Shows the panel; with no tabs it shows a new tab. */
export function show(state: TabPanelState, row: readonly RowTab[]): TabPanelState {
  if (row.length > 0) return { ...state, shown: true }
  return openNewTab(state)
}

export const hide = (state: TabPanelState): TabPanelState => ({ ...state, shown: false })


// Storage.

/** A client request id as CreateTerminal takes it. */
const TERMINAL_REQUEST = /^[A-Za-z0-9_-]{1,64}$/

interface StoredPanel extends TabPanelState {
  /** When the session's page last opened or changed it. */
  at: number
}

type Store = Record<string, StoredPanel>

const isObject = (value: unknown): value is Record<string, unknown> => typeof value === "object" && value !== null
const optionalString = (value: unknown) => value === undefined || typeof value === "string"

function parseTarget(value: unknown): LibraryTarget | null {
  if (!isObject(value) || typeof value.itemId !== "string" || value.itemId === "") return null
  if (!optionalString(value.path) || !optionalString(value.sessionId)) return null
  if (value.version !== undefined && !(typeof value.version === "number" && Number.isInteger(value.version))) return null
  return targetOf(value as unknown as LibraryTarget)
}

function parseView(value: unknown, depth = 0): PanelView | null {
  if (!isObject(value) || depth > 16) return null
  const target = parseTarget(value.ref)
  const ref = value.ref as Record<string, unknown> | undefined
  if (!target || typeof ref?.name !== "string") return null
  if (!optionalString(value.directory)) return null
  const back = value.back === undefined ? undefined : parsePlace(value.back, depth + 1)
  if (back === null) return null
  return {
    ref: { ...target, name: ref.name },
    ...(value.directory === undefined ? {} : { directory: value.directory as string }),
    ...(back === undefined ? {} : { back }),
  }
}

/** Components as the server takes them: none empty, `.` or `..`, and no NUL. */
const cleanComponents = (value: string) => !value.includes("\0") && value.split("/").every((c) => c !== "" && c !== "." && c !== "..")

/** A relative path as the server takes it (`""` the top). */
const wellFormedPath = (value: string) => value === "" || (!value.startsWith("/") && cleanComponents(value))

/** A path as a Files tab keeps it (an expanded directory, the row with focus): well formed, not too long. */
function isTreePath(value: unknown): value is string {
  return typeof value === "string" && value.length <= MAX_TREE_PATH && wellFormedPath(value)
}

/**
 * A file's path as its tab keeps it: relative and well formed but not the
 * top, or absolute and lexically clean but not `/`; no longer than the
 * server takes.
 */
export function isFilePath(value: unknown): value is string {
  if (typeof value !== "string" || value === "" || value === "/") return false
  if (new TextEncoder().encode(value).length > MAX_FILE_PATH_BYTES) return false
  return value.startsWith("/") ? cleanComponents(value.slice(1)) : wellFormedPath(value)
}

/** A path relative to a repository's root as the server takes it: 1 to 4096 bytes, well formed, not the top. */
export function isRepositoryPath(value: unknown): value is string {
  return typeof value === "string" && value !== "" && !value.startsWith("/") && new TextEncoder().encode(value).length <= MAX_FILE_PATH_BYTES && cleanComponents(value)
}

function parseChangesView(value: unknown): ChangesViewState {
  if (!isObject(value)) return EMPTY_CHANGES
  return boundChangesView({
    layout: value.layout === "tree" ? "tree" : "list",
    collapsed: Array.isArray(value.collapsed) ? value.collapsed.filter((key): key is string => typeof key === "string") : [],
    ...(typeof value.active === "string" ? { active: value.active } : {}),
    scrollTop: typeof value.scrollTop === "number" ? value.scrollTop : 0,
  })
}

function parseTree(value: unknown): FilesTreeState {
  if (!isObject(value)) return EMPTY_TREE
  return boundTree({
    expanded: Array.isArray(value.expanded) ? value.expanded.filter(isTreePath) : [],
    links: Array.isArray(value.links)
      ? value.links.filter((link): link is FilesTreeLink => isObject(link) && typeof link.path === "string" && typeof link.kind === "string")
      : [],
    timedOut: Array.isArray(value.timedOut) ? value.timedOut.filter(isTreePath) : [],
    ...(isTreePath(value.active) ? { active: value.active } : {}),
    scrollTop: typeof value.scrollTop === "number" ? value.scrollTop : 0,
    ...(isObject(value.search) && typeof value.search.query === "string"
      ? {
          search: {
            on: value.search.on === true,
            query: value.search.query,
            mode: value.search.mode === "content" ? ("content" as const) : ("files" as const),
            caseSensitive: value.search.caseSensitive === true,
            wholeWord: value.search.wholeWord === true,
            regex: value.search.regex === true,
          },
        }
      : {}),
  })
}

const parsePlace = (value: unknown, depth = 0): PanelPlace | null =>
  value === "attachments" ? "attachments" : parseView(value, depth)

function parseTab(value: unknown): StoredTab | null {
  if (!isObject(value) || typeof value.id !== "string" || value.id === "") return null
  const { id } = value
  const wrapped = value.wrap === true ? { wrap: true } : {}
  switch (value.kind) {
    case "preview": {
      const origin = parseTarget(value.origin)
      const name = isObject(value.origin) ? value.origin.name : undefined
      const view = parseView(value.view)
      return origin && typeof name === "string" && view ? { id, kind: "preview", origin: { ...origin, name }, view, ...wrapped } : null
    }
    case "attachments": {
      const place = parsePlace(value.place)
      return place === null ? null : { id, kind: "attachments", place, ...wrapped }
    }
    case "new": {
      if (typeof value.terminalRequest !== "string" || !TERMINAL_REQUEST.test(value.terminalRequest)) return { id, kind: "new" }
      const directory = value.terminalDirectory
      const where = typeof directory === "string" && directory !== "" && isTreePath(directory) ? { terminalDirectory: directory } : {}
      return { id, kind: "new", terminalRequest: value.terminalRequest, ...where }
    }
    case "files":
      return { id, kind: "files", tree: parseTree(value.tree) }
    case "file": {
      if (!isFilePath(value.path)) return null
      const size = value.sizeBytes
      const timedOut = value.timedOut === true ? { timedOut: true } : {}
      return typeof size === "number" && Number.isSafeInteger(size) && size >= 0
        ? { id, kind: "file", path: value.path, sizeBytes: size, ...wrapped, ...timedOut }
        : { id, kind: "file", path: value.path, ...wrapped, ...timedOut }
    }
    case "changes":
      return { id, kind: "changes", view: parseChangesView(value.view) }
    case "diff": {
      if (!isRepositoryPath(value.path) || (value.side !== "staged" && value.side !== "unstaged")) return null
      const layout: { layout?: DiffLayout } = value.layout === "split" || value.layout === "inline" ? { layout: value.layout } : {}
      return { id, kind: "diff", path: value.path, side: value.side, ...layout, ...wrapped }
    }
    case "ledger":
    case "issues":
    case "memory": {
      const place = isObject(value.place) ? value.place : {}
      if (!isPlacePath(place.path)) return null
      const view = boundView(isObject(value.view) ? (value.view as ProjectView) : undefined)
      return {
        id,
        kind: value.kind,
        place: boundPlace({ path: place.path, state: isObject(place.state) ? (place.state as ProjectPlaceState) : undefined }),
        ...(view === undefined ? {} : { view }),
      }
    }
    default:
      return null
  }
}

/** A stored panel, as far as it reads; whatever doesn't is left out. */
function parsePanel(value: unknown): StoredPanel | null {
  if (!isObject(value) || !Array.isArray(value.tabs) || !Array.isArray(value.order)) return null
  // A kind that has one tab at most keeps the first.
  const { tabs, replaced } = onePerKind(value.tabs.map(parseTab).filter((tab): tab is StoredTab => tab !== null))
  const fullView = value.fullView === true
  const kept = (id: unknown) => (typeof id === "string" ? (replaced.get(id) ?? id) : undefined)
  const lastTab = kept(value.lastTab)
  // The conversation is selected only in the full view; out of it, the tab selected before it.
  const selected =
    typeof value.selected !== "string" ? null : value.selected === CONVERSATION_TAB && !fullView ? (lastTab ?? null) : kept(value.selected)!
  return {
    shown: value.shown === true,
    fullView,
    tabs,
    order: value.order.filter((id): id is string => typeof id === "string" && !replaced.has(id)),
    selected,
    ...(selected === CONVERSATION_TAB && lastTab !== undefined ? { lastTab } : {}),
    ...(value.keepSidebar === true ? { keepSidebar: true } : {}),
    ...(value.composerAway === true ? { composerAway: true } : {}),
    at: typeof value.at === "number" ? value.at : 0,
  }
}

function readStore(): Store {
  try {
    const parsed: unknown = JSON.parse(window.localStorage.getItem(TAB_PANEL_STORAGE_KEY) ?? "{}")
    return isObject(parsed) ? (parsed as Store) : {}
  } catch {
    return {}
  }
}

function writeStore(store: Store) {
  try {
    window.localStorage.setItem(TAB_PANEL_STORAGE_KEY, JSON.stringify(store))
  } catch {
    // Not kept where storage is unavailable or full.
  }
}

/** Whether a panel is as a session's page finds it with nothing kept. */
const isEmpty = (state: TabPanelState) =>
  !state.shown &&
  !state.fullView &&
  state.tabs.length === 0 &&
  state.order.length === 0 &&
  !state.keepSidebar &&
  !state.composerAway

/** A session's panel as this browser keeps it (`EMPTY_PANEL` when it keeps none). */
export function loadPanel(sessionId: string): TabPanelState {
  const panel = parsePanel(readStore()[sessionId])
  if (!panel) return EMPTY_PANEL
  const { at: _at, ...state } = panel
  return state
}

/** Forgets what this browser keeps of a session's panel (a draft deleted). */
export function forgetPanel(sessionId: string) {
  const store = readStore()
  if (!(sessionId in store)) return
  delete store[sessionId]
  writeStore(store)
}

/**
 * Keeps a session's panel, as the one opened most recently; past
 * `MAX_STORED_PANELS` the least recently opened go. Read again before each
 * write, so another tab's sessions are kept.
 */
export function savePanel(sessionId: string, state: TabPanelState, now = Date.now()) {
  const store = readStore()
  delete store[sessionId]
  const { shown, fullView, tabs, order, selected, lastTab, keepSidebar, composerAway } = state
  if (!isEmpty(state)) {
    store[sessionId] = {
      shown,
      fullView,
      tabs,
      order,
      selected,
      ...(selected === CONVERSATION_TAB && lastTab !== undefined ? { lastTab } : {}),
      ...(keepSidebar ? { keepSidebar } : {}),
      ...(composerAway ? { composerAway } : {}),
      at: now,
    }
  }
  const ids = Object.keys(store)
  if (ids.length > MAX_STORED_PANELS) {
    const byAge = ids.sort((a, b) => (Number(store[a]?.at) || 0) - (Number(store[b]?.at) || 0))
    for (const id of byAge.slice(0, ids.length - MAX_STORED_PANELS)) delete store[id]
  }
  writeStore(store)
}
