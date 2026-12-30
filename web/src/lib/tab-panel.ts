// The state of a session page's tab panel: whether it is shown and
// maximized, the tabs this browser keeps for the session, the order of
// every tab in the row (tabs supplied from elsewhere, such as the server,
// included) and the selected one. Kept per session in this browser
// (`localStorage`), for the sessions opened most recently. Pure functions:
// the panel component (`components/library/tab-panel.tsx`) holds the state
// and the kinds of tab (`components/library/tab-kinds.ts`) show it.

import type { LibraryRef, LibraryTarget } from "./library-refs"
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
   * "Terminal" card was chosen, and this is the CreateTerminal request
   * (its client request id) the tab waits for, so a reload finds the
   * terminal it made.
   */
  | { id: string; kind: "new"; terminalRequest?: string }
  /** The session's working directory on its device, as a tree. One at most. */
  | { id: string; kind: "files"; tree: FilesTreeState }
  /**
   * A file on the session's device, read only: one of the working
   * directory by its relative path (as the tree has it), any other by its
   * absolute path (see `fileTabPath` in `api/session-files.ts`).
   * `sizeBytes`: its size as the tree listed it, shown until the file is
   * read.
   */
  | { id: string; kind: "file"; path: string; sizeBytes?: number; wrap?: boolean; timedOut?: boolean }

/** Any tab of the row: kept here, or supplied from elsewhere. */
export interface RowTab {
  id: string
  kind: string
}

export interface TabPanelState {
  shown: boolean
  maximized: boolean
  /** The tabs this browser keeps, in no particular order. */
  tabs: StoredTab[]
  /** The ids of the row's tabs in order, supplied ones included. */
  order: string[]
  /** The selected tab's id. */
  selected: string | null
  /**
   * Showing the panel doesn't collapse the sidebar on this session's page:
   * the user opened the sidebar while the panel had collapsed it.
   */
  keepSidebar?: boolean
}

export const EMPTY_PANEL: TabPanelState = { shown: false, maximized: false, tabs: [], order: [], selected: null }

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

/** The selected tab of a row: the state's, or the last one when that is gone. */
export function selectedOf(state: TabPanelState, row: readonly RowTab[]): string | null {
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
 * selects its tab, or opens one at the end. `sizeBytes`: its size as listed.
 */
export function openSessionFile(state: TabPanelState, path: string, sizeBytes?: number): TabPanelState {
  // Only a path this browser keeps (any the server accepts), so the tab is there after a reload too.
  if (!isFilePath(path)) return state
  const existing = state.tabs.find((tab) => tab.kind === "file" && tab.path === path)
  // Pressed again: a file whose last read timed out is read again (as it is selected).
  if (existing) return { ...setFileTimedOut(state, existing.id, false), shown: true, selected: existing.id }
  return append(state, { id: newId("file"), kind: "file", path, ...(sizeBytes === undefined ? {} : { sizeBytes }) })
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
  }
}

/** Keeps what a Files tab's tree shows now. */
export function setTree(state: TabPanelState, id: string, tree: FilesTreeState): TabPanelState {
  return {
    ...state,
    tabs: state.tabs.map((tab) => (tab.id === id && tab.kind === "files" ? { ...tab, tree: boundTree(tree) } : tab)),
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
      if (tab.id !== id || (tab.kind !== "preview" && tab.kind !== "attachments" && tab.kind !== "file")) return tab
      const { wrap: _was, ...rest } = tab
      return wrap ? { ...rest, wrap: true } : rest
    }),
  }
}

export function openNewTab(state: TabPanelState): TabPanelState {
  return append(state, { id: newId("new"), kind: "new" })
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

export const select = (state: TabPanelState, id: string): TabPanelState => ({ ...state, shown: true, selected: id })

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
  if (rest.length === 0) return { ...next, shown: false, selected: null }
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
  if (rest.length === 0) return { ...next, shown: false, selected: null }
  const left = (id: string | undefined) => id !== undefined && rest.some((tab) => tab.id === id)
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

/**
 * Shows the panel; with no tabs it shows a new tab where one may be
 * opened, and stays hidden where none may (an agent's page).
 */
export function show(state: TabPanelState, row: readonly RowTab[], newTabs: boolean): TabPanelState {
  if (row.length > 0) return { ...state, shown: true }
  return newTabs ? openNewTab(state) : state
}

export const hide = (state: TabPanelState): TabPanelState => ({ ...state, shown: false })

export const setMaximized = (state: TabPanelState, maximized: boolean): TabPanelState => ({ ...state, maximized })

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
    case "new":
      return typeof value.terminalRequest === "string" && TERMINAL_REQUEST.test(value.terminalRequest)
        ? { id, kind: "new", terminalRequest: value.terminalRequest }
        : { id, kind: "new" }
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
    default:
      return null
  }
}

/** A stored panel, as far as it reads; whatever doesn't is left out. */
function parsePanel(value: unknown): StoredPanel | null {
  if (!isObject(value) || !Array.isArray(value.tabs) || !Array.isArray(value.order)) return null
  const tabs = value.tabs.map(parseTab).filter((tab): tab is StoredTab => tab !== null)
  return {
    shown: value.shown === true,
    maximized: value.maximized === true,
    tabs,
    order: value.order.filter((id): id is string => typeof id === "string"),
    selected: typeof value.selected === "string" ? value.selected : null,
    ...(value.keepSidebar === true ? { keepSidebar: true } : {}),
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
  !state.shown && !state.maximized && state.tabs.length === 0 && state.order.length === 0 && !state.keepSidebar

/** A session's panel as this browser keeps it (`EMPTY_PANEL` when it keeps none). */
export function loadPanel(sessionId: string): TabPanelState {
  const panel = parsePanel(readStore()[sessionId])
  if (!panel) return EMPTY_PANEL
  const { at: _at, ...state } = panel
  return state
}

/**
 * Keeps a session's panel, as the one opened most recently; past
 * `MAX_STORED_PANELS` the least recently opened go. Read again before each
 * write, so another tab's sessions are kept.
 */
export function savePanel(sessionId: string, state: TabPanelState, now = Date.now()) {
  const store = readStore()
  delete store[sessionId]
  const { shown, maximized, tabs, order, selected, keepSidebar } = state
  if (!isEmpty(state)) store[sessionId] = { shown, maximized, tabs, order, selected, ...(keepSidebar ? { keepSidebar } : {}), at: now }
  const ids = Object.keys(store)
  if (ids.length > MAX_STORED_PANELS) {
    const byAge = ids.sort((a, b) => (Number(store[a]?.at) || 0) - (Number(store[b]?.at) || 0))
    for (const id of byAge.slice(0, ids.length - MAX_STORED_PANELS)) delete store[id]
  }
  writeStore(store)
}
