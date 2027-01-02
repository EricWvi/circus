// The session page's panel of tabs, beside the conversation: previews of
// Library references and attachments opened from the messages and the
// composer, the session's attachments, a new tab that offers what to open
// (the kinds are in `tab-kinds.ts`). A row of tabs at its top; its left edge
// drags to resize it (about 40 % of the page at first; the width is kept in
// this browser). A button at the end of the session's title row and Ctrl+`
// show and hide it; hiding keeps the tabs, and closing the last tab hides
// it. In the full view its row spans the page with the conversation as a
// pinned tab at its start, and a floating composer lies over the other
// tabs (see docs/design/full-view.md). On a phone it is a full-screen
// sheet. What it holds is kept per session (`lib/tab-panel.ts`).

import {
  ChevronRightIcon,
  ExpandIcon,
  MessageSquareIcon,
  PanelRightCloseIcon,
  PanelRightOpenIcon,
  PinIcon,
  PlusIcon,
  RefreshCwIcon,
  ShrinkIcon,
  XIcon,
} from "lucide-react"
import {
  useCallback,
  useEffect,
  useId,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  type CSSProperties,
  type KeyboardEvent as ReactKeyboardEvent,
  type ReactNode,
} from "react"
import { createPortal } from "react-dom"
import { useTranslation } from "react-i18next"

import { Button } from "@/components/ui/button"
import { ContextMenu, ContextMenuContent, ContextMenuItem, ContextMenuSeparator, ContextMenuTrigger } from "@/components/ui/context-menu"
import { Tooltip, TooltipContent, TooltipTrigger } from "@/components/ui/tooltip"
import { Sheet, SheetContent, SheetTitle } from "@/components/ui/sheet"
import { useIsMobile } from "@/hooks/use-mobile"
import { startKeyboardNavigation } from "@/lib/input-modality"
import type { LibraryRef } from "@/lib/library-refs"
import {
  adoptRow,
  asNewForm,
  chooseAttachments,
  chooseChanges,
  chooseFiles,
  chooseProjectTab,
  chooseTerminal,
  openAttachments,
  openTerminalTab,
  closeTab,
  closeTabs,
  CONVERSATION_TAB,
  DEFAULT_PANEL_SHARE,
  enterFullView,
  forgetSupplied,
  hide,
  leaveFullView,
  loadPanel,
  EMPTY_PANEL,
  MAX_PANEL_SHARE,
  mergePanels,
  MIN_PANEL_SHARE,
  navigate,
  needsDraft,
  openProjectTab,
  openChanges,
  openDiff,
  openFiles,
  openNewTab,
  openPreview,
  openSessionFile,
  PANEL_WIDTH_KEY,
  promoteNewForm,
  replaceTab,
  rowOf,
  savePanel,
  select,
  selectConversation,
  selectedOf,
  setComposerAway,
  setFileTimedOut,
  setProjectPlace,
  setProjectView,
  setLineHandled,
  setChangesView,
  setDiffLayout,
  setTree,
  showInFiles,
  setWrap,
  show,
  withoutDraft,
  wrapOf,
  type ChangesViewState,
  type DiffLayout,
  type DiffSide,
  type FilesTreeState,
  type PanelForm,
  type PanelPlace,
  type ProjectPlace,
  type ProjectTabKind,
  type ProjectView,
  type TabPanelState,
} from "@/lib/tab-panel"
import { cn } from "@/lib/utils"

import { kindOf, usesLocation, useSuppliedTabs, type PanelTab, type TabKind } from "./tab-kinds"
import { draftlessPanelKey, publishPanelSidebar, setSidebarKeeper } from "./panel-sidebar"
import { PreviewWrapContext } from "./preview-wrap"
import { keepAttachmentsOpener, TabPanelContext, useTabPanel, type TabPanelControl } from "./tab-panel-context"

/** How long a request that the next floating composer open its card holds (the page changes at once). */
const CARD_REQUEST_MS = 2000
/** How far an arrow key moves the edge. */
const KEY_STEP = 0.05
/** The shortcut as the tooltips write it, the same on every platform. */
const SHORTCUT = "Ctrl+`"

const clampShare = (share: number) => Math.min(MAX_PANEL_SHARE, Math.max(MIN_PANEL_SHARE, share))

function loadShare(): number {
  try {
    const value = Number(window.localStorage.getItem(PANEL_WIDTH_KEY))
    return Number.isFinite(value) && value > 0 ? clampShare(value) : DEFAULT_PANEL_SHARE
  } catch {
    return DEFAULT_PANEL_SHARE
  }
}

function saveShare(share: number) {
  try {
    window.localStorage.setItem(PANEL_WIDTH_KEY, String(Math.round(share * 1000) / 1000))
  } catch {
    // Not kept where storage is unavailable.
  }
}

/**
 * Whether `element` is inside a modal dialog other than `own` (the
 * panel's sheet). Popovers, menus and selects also have the dialog role
 * at times, but stand in a popper's wrapper; a modal dialog doesn't.
 */
function underModalDialog(element: Element | null, own: Element | null): boolean {
  const dialog = element?.closest("[role=dialog], [role=alertdialog]")
  if (!dialog || dialog === own) return false
  return dialog.getAttribute("role") === "alertdialog" || !dialog.closest("[data-radix-popper-content-wrapper]")
}

/** Ctrl and the key left of 1 (by its place, whatever it types), and no other modifier. */
const isShortcut = (event: KeyboardEvent) =>
  event.code === "Backquote" && event.ctrlKey && !event.altKey && !event.metaKey && !event.shiftKey

/** What a tab's menu does: reads the tab again (kinds with `refresh`), or closes the tab, the others, those to its right, all of them. */
type TabMenuAction = "refresh" | "close" | "closeOthers" | "closeRight" | "closeAll"

/** Where focus goes after a change: what the selected tab shows, its tab, or back to the page. */
type FocusTarget = "content" | "tab" | "back" | null

/** A panel as it opens for `sessionId` (none: nothing kept) on a page of `form`. */
function initialPanel(sessionId: string | null, form: PanelForm): TabPanelState {
  const kept = sessionId === null ? EMPTY_PANEL : loadPanel(sessionId)
  return form === "new" ? asNewForm(kept) : kept
}

/**
 * The page's content with the panel beside it, and the control that opens
 * it for what is inside. `sessionId` names the session whose panel it is
 * (null: the new session page before it has a draft, whose panel nothing
 * keeps: it holds only tabs that need no draft, or a phone's new tab).
 * Another session's id gives its own panel as this browser keeps it. On
 * the new session page of the same project, the first id after none (the
 * draft made) keeps what was opened meanwhile, and none after an id (the
 * draft gone) keeps the tabs that need no draft. `projectId`: the
 * project the page is of.
 * `form` says which page it is on: a session's, or the new session page
 * (the full view's row with the page as its pinned tab, shown only while
 * there are tabs, and no way out). In the full view, `conversation` is what
 * the pinned tab shows (its title), and `floating` lies over the other tabs
 * (the floating composer; a page may also portal one into
 * `floatingSlot` of the control). `onConversationShown` is told whether
 * the session's conversation is on screen: the page's, or the floating
 * composer's card. `onLastClosed`: the user closed the new session page's
 * last tab.
 */
export function TabPanelLayout({
  sessionId,
  projectId = "",
  form = "session",
  conversation,
  floating,
  onConversationShown,
  onLastClosed,
  children,
}: {
  sessionId: string | null
  projectId?: string
  form?: PanelForm
  conversation?: { title: string }
  floating?: ReactNode
  onConversationShown?: (shown: boolean) => void
  onLastClosed?: () => void
  children: ReactNode
}) {
  const { t } = useTranslation()
  const mobile = useIsMobile()
  const newForm = form === "new"
  const [state, setState] = useState<TabPanelState>(() => initialPanel(sessionId, form))
  // Shown before the source listed its tabs, with none to show: the panel
  // shows, empty, and a new tab opens once the list has come with none.
  const [awaitingList, setAwaitingList] = useState(false)
  // How many times each tab's menu's Refresh was chosen while its content showed.
  const [refreshes, setRefreshes] = useState<Record<string, number>>({})
  // Kept on each change, and on opening the page (the most recently opened stay).
  useEffect(() => {
    if (sessionId !== null) savePanel(sessionId, state)
  }, [sessionId, state])
  const supplied = useSuppliedTabs(sessionId)
  const { loading, owns } = supplied
  // The source's ids in the order that it doesn't supply: still to come
  // while it is loading (they hold their places, as placeholders), gone for
  // good once it has listed.
  const absent = useMemo(
    () =>
      state.order
        .filter((id) => owns(id) && !supplied.tabs.some((tab) => tab.id === id))
        .map((id): PanelTab => ({ id, kind: "pending" })),
    [state.order, supplied.tabs, owns],
  )
  const suppliedTabs = useMemo(() => (loading ? [...supplied.tabs, ...absent] : supplied.tabs), [loading, supplied.tabs, absent])
  if (!loading && absent.length > 0) {
    // Gone for good: they leave the order (and this browser's storage).
    const gone = absent.map((tab) => tab.id)
    setState((s) => forgetSupplied(s, rowOf(s, [...supplied.tabs, ...absent]), gone))
  }
  const row: PanelTab[] = useMemo(() => rowOf(state, suppliedTabs), [state, suppliedTabs])
  // Another session's panel, as this browser keeps it. On the same project's new
  // session page, the first after none (its draft, once made) keeps what was opened,
  // with what is kept for it; none after one (the draft gone) keeps the tabs that need
  // no draft, in the page's memory. The same session going from the new session page
  // to its own (its first message made the draft this session): its full view as it
  // was; without a draft, the session starts without the page's tabs.
  const [stateOf, setStateOf] = useState({ sessionId, form, projectId })
  if (stateOf.sessionId !== sessionId || stateOf.form !== form || stateOf.projectId !== projectId) {
    setStateOf({ sessionId, form, projectId })
    const samePage = stateOf.form === "new" && form === "new" && stateOf.projectId === projectId
    if (stateOf.sessionId !== sessionId || stateOf.projectId !== projectId) {
      const next = initialPanel(sessionId, form)
      const kept =
        samePage && stateOf.sessionId === null && state.tabs.length > 0
          ? mergePanels(next, state)
          : samePage && sessionId === null
            ? withoutDraft(state)
            : next
      setState(form === "new" ? asNewForm(kept) : kept)
      setAwaitingList(false)
      setRefreshes({})
    } else if (form === "new") setState(asNewForm)
    else if (stateOf.form === "new") setState(sessionId === null ? EMPTY_PANEL : promoteNewForm(state, row))
  }
  // Not on a phone: a stored full view shows the sheet there. The new
  // session page's row shows while it has tabs.
  const fullView = !mobile && (newForm ? row.length > 0 : state.fullView)
  const selectedId = selectedOf(state, row, fullView)
  // The conversation's pinned tab is selected: the page shows under the row.
  const pinned = fullView && selectedId === CONVERSATION_TAB
  // The page (its conversation and composer) is on screen.
  const pageShown = !fullView || pinned
  // The floating composer's card is open, its conversation on screen.
  const [cardOpen, setCardOpen] = useState(false)
  const conversationShown = pageShown || cardOpen
  const reportShown = useRef(onConversationShown)
  useLayoutEffect(() => {
    reportShown.current = onConversationShown
  })
  useLayoutEffect(() => reportShown.current?.(conversationShown), [conversationShown])
  const selected = row.find((tab) => tab.id === selectedId) ?? null
  if (awaitingList && !loading) {
    setAwaitingList(false)
    if (state.shown && row.length === 0) setState(openNewTab)
  }
  // The full view shows its row with no tabs too: the pinned conversation is there.
  const shown = fullView || (state.shown && (row.length > 0 || (awaitingList && loading)))

  // The sidebar beside the page collapses while the panel shows, unless the
  // session keeps it (see `panel-sidebar.ts`): told before the frame is drawn.
  // The new session page without a draft goes by a key of its project's.
  const keepSidebar = state.keepSidebar === true
  const sidebarKey = sessionId ?? (newForm && projectId !== "" ? draftlessPanelKey(projectId) : null)
  useLayoutEffect(() => {
    if (sidebarKey !== null) publishPanelSidebar(sidebarKey, { shown, keepSidebar })
  }, [sidebarKey, shown, keepSidebar])
  useEffect(
    () =>
      sidebarKey === null
        ? undefined
        : setSidebarKeeper(sidebarKey, (keep) => setState((s) => ((s.keepSidebar === true) === keep ? s : { ...s, keepSidebar: keep }))),
    [sidebarKey],
  )

  const [share, setShare] = useState(loadShare)
  const baseId = useId()
  const ids = useMemo(() => ({ tab: (id: string) => `${baseId}tab-${id}`, content: (id: string) => `${baseId}content-${id}` }), [baseId])
  const container = useRef<HTMLDivElement>(null)
  const page = useRef<HTMLDivElement>(null)
  const panel = useRef<HTMLElement>(null)
  const sheetContent = useRef<HTMLDivElement>(null)
  const toggleButton = useRef<HTMLButtonElement | null>(null)
  const takeToggle = useCallback((button: HTMLButtonElement | null) => {
    toggleButton.current = button
  }, [])
  const focusNext = useRef<FocusTarget>(null)

  /** Changes the state (the row's order as it shows first), then moves focus as `focus` says. */
  const update = useCallback(
    (change: (s: TabPanelState) => TabPanelState, focus: FocusTarget = "content") => {
      focusNext.current = focus
      setState((s) => change(adoptRow(s, rowOf(s, suppliedTabs))))
    },
    [suppliedTabs],
  )
  const focusBack = useCallback(() => {
    const target = toggleButton.current?.isConnected ? toggleButton.current : page.current
    target?.focus({ preventScroll: true })
  }, [])
  // Whether focus is in the panel, so that hiding it would drop focus.
  const focusInPanel = useCallback(() => {
    const active = document.activeElement
    return !!active && (!!panel.current?.contains(active) || !!sheetContent.current?.contains(active))
  }, [])

  const hidePanel = useCallback(() => update(hide, focusInPanel() ? "back" : null), [update, focusInPanel])
  const showPanel = useCallback(() => {
    // Before the source listed its tabs, a new tab would come before them.
    if (loading && row.length === 0) {
      setAwaitingList(true)
      update((s) => ({ ...s, shown: true }))
      return
    }
    update((s) => show(s, rowOf(s, suppliedTabs)))
  }, [update, suppliedTabs, loading, row.length])
  const toggle = shown ? hidePanel : showPanel

  // Ctrl+` shows and hides it, wherever focus is (a text field too, a
  // popover or a menu), but not from behind a modal dialog of something
  // else. It does nothing in the full view, which only its buttons leave,
  // nor on the new session page's, which has no way out (but on a phone).
  const shortcut = useRef<(() => void) | null>(toggle)
  useEffect(() => {
    shortcut.current = fullView || (newForm && !mobile) ? null : toggle
  })
  useEffect(() => {
    const onKey = (event: KeyboardEvent) => {
      if (!isShortcut(event)) return
      if (underModalDialog(document.activeElement, sheetContent.current)) return
      event.preventDefault()
      event.stopPropagation()
      if (event.repeat || !shortcut.current) return
      // From a terminal, where Tab belongs to the program, the shortcut is
      // how a keyboard user leaves: the toggle that takes focus shows its ring.
      if (document.activeElement?.closest(".xterm")) startKeyboardNavigation()
      shortcut.current?.()
    }
    window.addEventListener("keydown", onKey, true)
    return () => window.removeEventListener("keydown", onKey, true)
  }, [])

  // The row, the selection and what to tell as they are now, for what runs after a change.
  const latestRow = useRef(row)
  const latestSelected = useRef(selectedId)
  const lastClosed = useRef(onLastClosed)
  useEffect(() => {
    latestRow.current = row
    latestSelected.current = selectedId
    lastClosed.current = onLastClosed
  })

  // Tabs being closed: pressing a close button again while its kind asks
  // (or closes at its source) does nothing.
  const closing = useRef(new Set<string>())
  const closeOne = useCallback(
    async (tab: PanelTab) => {
      if (closing.current.has(tab.id)) return
      const kind = kindOf(tab)
      closing.current.add(tab.id)
      try {
        if (kind.confirmClose && !(await kind.confirmClose(tab))) return
      } finally {
        closing.current.delete(tab.id)
      }
      // Focus goes to the tab selected next; closing the last hides the
      // panel, or in the full view selects the pinned conversation. The new
      // session page's row goes with its last tab: focus goes back to the page.
      const rest = latestRow.current.filter((other) => other.id !== tab.id)
      const last = rest.length === 0
      update((s) => closeTab(s, rowOf(s, suppliedTabs), tab.id), !last || (fullView && !newForm) ? "tab" : "back")
      // In the same render as the change above: the source drops it.
      if (!state.tabs.some((kept) => kept.id === tab.id)) supplied.close(tab as never)
      kind.closed?.(tab)
      // The new session page's draft goes with its last tab that needs it.
      if (newForm && !rest.some(needsDraft)) lastClosed.current?.()
    },
    [state.tabs, supplied, suppliedTabs, update, fullView, newForm],
  )

  // Several tabs closed together (a tab's menu), each kind's way: kinds that
  // ask before closing ask once for all of their tabs; canceling keeps
  // every tab asked for open but those closed at their source already.
  const closeSeveral = useCallback(
    async (tabs: readonly PanelTab[], options: { select?: string; fallback?: string }) => {
      const targets = tabs.filter((tab) => !closing.current.has(tab.id))
      if (targets.length === 0) return
      for (const tab of targets) closing.current.add(tab.id)
      let closingIds: string[]
      let proceed = true
      try {
        const asking = new Map<TabKind<PanelTab>, PanelTab[]>()
        for (const tab of targets) {
          const kind = kindOf(tab)
          if (kind.confirmCloseMany || kind.confirmClose) asking.set(kind, [...(asking.get(kind) ?? []), tab])
        }
        const asked = new Set<string>()
        const closed = new Set<string>()
        for (const [kind, ofKind] of asking) {
          for (const tab of ofKind) asked.add(tab.id)
          if (!proceed) continue
          if (kind.confirmCloseMany) {
            const outcome = await kind.confirmCloseMany(ofKind)
            for (const id of outcome.closed) closed.add(id)
            proceed = outcome.proceed
          } else {
            for (const tab of ofKind) if (await kind.confirmClose!(tab)) closed.add(tab.id)
          }
        }
        closingIds = targets.filter((tab) => (asked.has(tab.id) ? closed.has(tab.id) : proceed)).map((tab) => tab.id)
      } finally {
        for (const tab of targets) closing.current.delete(tab.id)
      }
      if (closingIds.length === 0) return
      // Focus goes to the tab selected next; closing every tab hides the panel.
      const remaining = latestRow.current.filter((tab) => !closingIds.includes(tab.id))
      const rest = remaining.length > 0
      const left = (fullView && !newForm) || rest
      // Canceled, the selection goes as closing those tabs alone would send it.
      update((s) => closeTabs(s, rowOf(s, suppliedTabs), closingIds, proceed ? options : {}), left ? "tab" : "back")
      for (const tab of targets) {
        if (!closingIds.includes(tab.id)) continue
        if (!state.tabs.some((kept) => kept.id === tab.id)) supplied.close(tab as never)
        kindOf(tab).closed?.(tab)
      }
      if (newForm && !remaining.some(needsDraft)) lastClosed.current?.()
    },
    [state.tabs, supplied, suppliedTabs, update, fullView, newForm],
  )
  const onMenu = useCallback(
    (action: TabMenuAction, tab: PanelTab) => {
      const all = latestRow.current
      const at = all.findIndex((other) => other.id === tab.id)
      if (at < 0) return
      switch (action) {
        case "refresh": {
          const { refresh, refreshUnshown } = kindOf(tab)
          if (!refresh) break
          // Shown, its content reads again; not shown (unmounted), the tab
          // as kept lets go of what it holds back and what it read counts
          // as old, so its next showing reads everything. Neither selects
          // it nor moves focus.
          if (tab.id === latestSelected.current) setRefreshes((counts) => ({ ...counts, [tab.id]: (counts[tab.id] ?? 0) + 1 }))
          else {
            setState((s) => ({ ...s, tabs: s.tabs.map((kept) => (kept.id === tab.id ? (refresh(kept) as typeof kept) : kept)) }))
            if (sessionId !== null) refreshUnshown?.(sessionId)
          }
          break
        }
        case "close":
          void closeOne(tab)
          break
        case "closeOthers":
          void closeSeveral(
            all.filter((other) => other.id !== tab.id),
            { select: tab.id },
          )
          break
        case "closeRight":
          void closeSeveral(all.slice(at + 1), { fallback: tab.id })
          break
        case "closeAll":
          void closeSeveral(all, {})
          break
      }
    },
    [closeOne, closeSeveral, sessionId],
  )

  // A notice's "Show attachments" finds this panel while it is on the page.
  useEffect(
    () => (sessionId === null ? undefined : keepAttachmentsOpener(sessionId, () => update((s) => openAttachments(s)))),
    [sessionId, update],
  )

  // Where a page puts its floating composer (a portal), over the selected tab's content.
  const [floatingSlot, setFloatingSlot] = useState<HTMLDivElement | null>(null)
  // The next floating composer to mount opens its card (the new session page's first message was sent from one):
  // asked when, so that it lapses when none mounts as the page changes.
  const cardRequest = useRef(-Infinity)
  const control = useMemo<TabPanelControl>(
    () => ({
      open: (ref: LibraryRef) => update((s) => openPreview(s, ref)),
      openFile: (path: string, line?: number) => update((s) => openSessionFile(s, path, undefined, line)),
      openTerminal: (request: string, directory: string) => update((s) => openTerminalTab(s, request, directory)),
      openAttachments: () => update((s) => openAttachments(s)),
      openFiles: () => update((s) => openFiles(s)),
      openChanges: () => update((s) => openChanges(s)),
      openProject: (kind: ProjectTabKind, place?: ProjectPlace) => update((s) => openProjectTab(s, kind, place)),
      tabs: row.map((tab) => ({
        id: tab.id,
        kind: tab.kind,
        title: kindOf(tab).title(tab, t),
        ...(tab.kind === "terminal" ? { terminalId: tab.terminal.terminalId } : {}),
        usesLocation: usesLocation(tab),
        needsDraft: needsDraft(tab),
      })),
      dropTabs: (dropIds: readonly string[]) => {
        const dropping = latestRow.current.filter((tab) => dropIds.includes(tab.id))
        if (dropping.length === 0) return
        const rest = latestRow.current.some((tab) => !dropIds.includes(tab.id))
        update((s) => closeTabs(s, rowOf(s, suppliedTabs), dropIds), rest ? null : "back")
        for (const tab of dropping) {
          if (!state.tabs.some((kept) => kept.id === tab.id)) supplied.close(tab as never)
          kindOf(tab).closed?.(tab)
        }
      },
      current: shown && selected?.kind === "preview" ? selected.origin : null,
      sessionId: sessionId ?? "",
      projectId,
      form,
      shown,
      fullView,
      pageShown,
      conversationShown,
      floatingSlot,
      requestCard: () => {
        cardRequest.current = performance.now()
      },
      cardRequested: () => performance.now() - cardRequest.current < CARD_REQUEST_MS,
      clearCardRequest: () => {
        cardRequest.current = -Infinity
      },
      composerAway: state.composerAway === true,
      setComposerAway: (away: boolean) => setState((s) => setComposerAway(s, away)),
      setCardOpen,
      toggle,
      takeToggle,
    }),
    [update, shown, fullView, pageShown, conversationShown, floatingSlot, form, state.composerAway, state.tabs, selected, sessionId, projectId, toggle, takeToggle, row, t, supplied, suppliedTabs],
  )

  // Focus after a change: what the newly selected tab shows (the control
  // that led there is often gone, and focus would fall out of the page), or
  // the tab, or back to the page's toggle once the panel hides. On a phone
  // the sheet gives focus back as it closes. A content may name what takes
  // focus in it (`data-tab-autofocus`: a terminal).
  // A target not there yet (the phone's sheet before its content mounts,
  // an empty panel waiting for its list) waits for the render that has it.
  // A tabpanel left with focus while what takes it came in (a placeholder
  // that became a terminal) hands focus on.
  const focusContent = useCallback(
    (id: string | null) => {
      if (id === null) return false
      const element = document.getElementById(ids.content(id))
      if (!element) return false
      ;(element.querySelector<HTMLElement>("[data-tab-autofocus]") ?? element).focus({ preventScroll: true })
      return true
    },
    [ids],
  )
  useEffect(() => {
    const next = focusNext.current
    if (next === "back") {
      focusNext.current = null
      if (!mobile) focusBack()
    } else if (next === "tab") {
      const element = selectedId === null ? null : document.getElementById(ids.tab(selectedId))
      if (element) {
        focusNext.current = null
        element.focus({ preventScroll: true })
      }
    } else if (next === "content") {
      if (focusContent(selectedId)) focusNext.current = null
    } else if (selectedId !== null && document.activeElement?.id === ids.content(selectedId)) {
      document.activeElement.querySelector<HTMLElement>("[data-tab-autofocus]")?.focus({ preventScroll: true })
    }
  })

  // A kept tab whose supplied one is there gives it its place (a new tab
  // the terminal it created), focused if it was selected and focus was in
  // the panel or nowhere. After the focus effect, so the focus it asks
  // for is the next render's.
  const { replacement } = supplied
  useEffect(() => {
    for (const tab of state.tabs) {
      const to = replacement(tab)
      if (to === null || !suppliedTabs.some((other) => other.id === to)) continue
      const active = document.activeElement
      const focus = selectedId === tab.id && shown && (focusInPanel() || !active || active === document.body)
      // oxlint-disable-next-line react/set-state-in-effect -- follows the supplied list (the server's), once its tab is there
      update((s) => replaceTab(s, rowOf(s, suppliedTabs), tab.id, to), focus ? "content" : null)
      return
    }
  }, [state.tabs, replacement, suppliedTabs, selectedId, shown, update, focusInPanel])

  // Contents that stay mounted render once each, into a node of their own
  // that moves between the selected tab's panel and a hidden holder.
  const holder = useRef<HTMLDivElement>(null)
  const [keptNodes] = useState(() => new Map<string, HTMLDivElement>())
  const keptTabs = row.filter((tab) => kindOf(tab).keepMounted)
  const nodeFor = (id: string) => {
    let node = keptNodes.get(id)
    if (!node) {
      node = document.createElement("div")
      node.className = "h-full min-h-0"
      keptNodes.set(id, node)
    }
    return node
  }
  useEffect(() => {
    for (const [id, node] of keptNodes) {
      if (row.some((tab) => tab.id === id)) {
        if (!node.isConnected) holder.current?.appendChild(node)
      } else {
        node.remove()
        keptNodes.delete(id)
      }
    }
  })

  const contentProps = (tab: PanelTab) => ({
    tab,
    sessionId: sessionId ?? "",
    projectId,
    navigate: (place: PanelPlace) => update((s) => navigate(s, tab.id, place)),
    chooseAttachments: () => update((s) => chooseAttachments(s, tab.id)),
    chooseTerminal: (request: string) => update((s) => chooseTerminal(s, tab.id, request)),
    chooseFiles: () => update((s) => chooseFiles(s, tab.id)),
    chooseChanges: () => update((s) => chooseChanges(s, tab.id)),
    // What the list shows: not through `update`, which would take over where focus goes next.
    setChangesView: (view: ChangesViewState) => setState((s) => setChangesView(s, tab.id, view)),
    openDiff: (path: string, side: DiffSide) => update((s) => openDiff(s, path, side)),
    setDiffLayout: (layout: DiffLayout) => setState((s) => setDiffLayout(s, tab.id, layout)),
    close: () => void closeOne(tab),
    chooseProject: (kind: ProjectTabKind) => {
      update((s) => chooseProjectTab(s, tab.id, kind))
      // A new tab needs the draft; as when a tab closes, the new session page's draft goes
      // with the last that does (the project's pages' tabs stay in the page's memory).
      if (newForm && !latestRow.current.some((other) => other.id !== tab.id && needsDraft(other))) lastClosed.current?.()
    },
    // The page's own navigation: not through `update`, which would take over where focus
    // goes next (the page keeps it where its own links leave it, a decision's row of its tree).
    goPlace: (place: ProjectPlace) => setState((s) => setProjectPlace(s, tab.id, place)),
    openProject: (kind: ProjectTabKind, place: ProjectPlace) => update((s) => openProjectTab(s, kind, place)),
    // How a project page's tab was left: not through `update` either.
    setView: (view: ProjectView) => setState((s) => setProjectView(s, tab.id, view)),
    openFile: (path: string, sizeBytes?: number, line?: number) => update((s) => openSessionFile(s, path, sizeBytes, line)),
    showInFiles: (path: string) => update((s) => showInFiles(s, path)),
    // What the tree shows: not through `update`, which would take over where
    // focus goes next (the tree keeps it as it goes, after another tab was chosen).
    setTree: (tree: FilesTreeState) => setState((s) => setTree(s, tab.id, tree)),
    setTimedOut: (timedOut: boolean) => setState((s) => setFileTimedOut(s, tab.id, timedOut)),
    setLineHandled: (seq: number) => setState((s) => setLineHandled(s, tab.id, seq)),
    visible: shown && tab.id === selectedId,
    refreshes: refreshes[tab.id] ?? 0,
  })

  // What a tab shows, with whether its text previews wrap (a setting of the tab, kept with it).
  const contentOf = (tab: PanelTab, Content: ReturnType<typeof kindOf>["Content"]) => (
    <PreviewWrapContext.Provider
      value={{
        wrap: "wrap" in tab && wrapOf(tab),
        // Not through `update`, which would take over where focus goes next.
        setWrap: (wrap: boolean) => setState((s) => setWrap(s, tab.id, wrap)),
      }}
    >
      <Content {...contentProps(tab)} />
    </PreviewWrapContext.Provider>
  )

  const startResize = (event: React.PointerEvent) => {
    const box = container.current
    if (!box || event.button !== 0) return
    event.preventDefault()
    const move = (e: PointerEvent) => {
      const rect = box.getBoundingClientRect()
      if (rect.width <= 0) return
      setShare(clampShare((rect.right - e.clientX) / rect.width))
    }
    const end = () => {
      window.removeEventListener("pointermove", move)
      window.removeEventListener("pointerup", end)
      window.removeEventListener("pointercancel", end)
      document.body.style.removeProperty("cursor")
      setShare((s) => {
        saveShare(s)
        return s
      })
    }
    document.body.style.cursor = "col-resize"
    window.addEventListener("pointermove", move)
    window.addEventListener("pointerup", end)
    window.addEventListener("pointercancel", end)
  }

  const resizeBy = (delta: number) =>
    setShare((s) => {
      const next = clampShare(s + delta)
      saveShare(next)
      return next
    })

  const body = (
    <>
      <TabRow
        row={row}
        selectedId={selectedId}
        ids={ids}
        onSelect={(id, focus) =>
          update((s) => (id === CONVERSATION_TAB ? selectConversation(s, rowOf(s, suppliedTabs)) : select(s, id)), focus)
        }
        onClose={(tab) => void closeOne(tab)}
        onMenu={onMenu}
        onNew={() => update(openNewTab)}
        pinned={fullView ? { title: conversation?.title ?? t("tabPanel.conversation") } : null}
        // Focus stays on the button, which becomes the other one in its place. The
        // new session page's full view has no way out: no button, no ">".
        onFullView={mobile || newForm ? null : () => update((s) => (s.fullView ? leaveFullView(s, rowOf(s, suppliedTabs)) : enterFullView(s)), null)}
        // The restore button goes with the full view: focus goes to the selected tab.
        onRestore={newForm ? null : () => update((s) => leaveFullView(s, rowOf(s, suppliedTabs)), "tab")}
        onHide={hidePanel}
      />
      {/* With the conversation selected the page shows under the row, and this holds nothing. */}
      <div className={cn("relative min-h-0 flex-1 border-t", pinned && "hidden")} data-tab-contents>
        {row.map((tab) => {
          const kept = kindOf(tab).keepMounted
          const isSelected = tab.id === selectedId
          if (!kept && !isSelected) return null
          const { Content } = kindOf(tab)
          return (
            <div
              key={tab.id}
              role="tabpanel"
              id={ids.content(tab.id)}
              aria-labelledby={ids.tab(tab.id)}
              tabIndex={-1}
              hidden={!isSelected}
              className="h-full min-h-0 outline-none"
              data-tab-content={tab.kind}
            >
              {kept ? isSelected && <KeptSlot node={nodeFor(tab.id)} holder={holder} /> : contentOf(tab, Content)}
            </div>
          )
        })}
        {/* Over the selected tab's content in the full view: the floating composer. */}
        {fullView && !pinned && floating}
        {/* Or the page's own, portaled here (it stays inside the page's providers). */}
        {fullView && <div ref={setFloatingSlot} className="contents" data-floating-slot />}
      </div>
    </>
  )

  return (
    <TabPanelContext.Provider value={control}>
      <div ref={container} className="relative flex h-full min-h-0">
        {/* The same element in and out of the full view, so the conversation
            in it stays mounted as it is (its scroll, following its end). In the
            full view it is the pinned tab's content, under the row; while
            another tab is selected the panel lies over it: still there,
            neither seen nor reached. */}
        <div
          ref={page}
          tabIndex={-1}
          inert={fullView && !pinned}
          role={fullView ? "tabpanel" : undefined}
          id={fullView ? ids.content(CONVERSATION_TAB) : undefined}
          aria-labelledby={fullView ? ids.tab(CONVERSATION_TAB) : undefined}
          data-tab-content={fullView ? CONVERSATION_TAB : undefined}
          className={cn(
            "h-full min-h-0 min-w-0 flex-1 outline-none",
            // Under the row and its border.
            fullView && "pt-[calc(3rem+1px)]",
            fullView && !pinned && "invisible",
          )}
        >
          {children}
        </div>
        {shown && !mobile && (
          <aside
            ref={panel}
            aria-label={t("tabPanel.label")}
            data-tab-panel
            data-full-view={fullView || undefined}
            className={cn(
              "flex min-h-0 flex-col bg-background",
              fullView
                ? // The row across the page; with the conversation selected, only the row.
                  cn("absolute inset-x-0 top-0 z-20", pinned ? "border-b" : "bottom-0")
                : // At least 18rem, and at most what leaves the conversation 22rem.
                  "relative h-full w-[clamp(18rem,var(--panel-share),calc(100%-22rem))] shrink-0 border-l",
            )}
            style={{ "--panel-share": `${(share * 100).toFixed(1)}%` } as CSSProperties}
          >
            {!fullView && (
              <div
                role="separator"
                aria-orientation="vertical"
                aria-label={t("library.panel.resize")}
                aria-valuemin={Math.round(MIN_PANEL_SHARE * 100)}
                aria-valuemax={Math.round(MAX_PANEL_SHARE * 100)}
                aria-valuenow={Math.round(share * 100)}
                tabIndex={0}
                data-panel-resize
                className="absolute inset-y-0 -left-1.5 z-10 w-3 cursor-col-resize touch-none outline-none after:absolute after:inset-y-0 after:left-1/2 after:w-px after:-translate-x-1/2 hover:after:w-0.5 hover:after:bg-ring focus-visible:after:w-0.5 focus-visible:after:bg-ring"
                onPointerDown={startResize}
                onKeyDown={(e) => {
                  if (e.key === "ArrowLeft") resizeBy(KEY_STEP)
                  else if (e.key === "ArrowRight") resizeBy(-KEY_STEP)
                  else return
                  e.preventDefault()
                }}
              />
            )}
            {body}
          </aside>
        )}
        <div ref={holder} hidden />
      </div>
      {mobile && (
        <Sheet open={shown} onOpenChange={(next) => (next ? showPanel() : hidePanel())}>
          <SheetContent
            ref={sheetContent}
            side="right"
            showCloseButton={false}
            aria-describedby={undefined}
            data-tab-panel
            className="gap-0 p-0 data-[side=right]:w-full data-[side=right]:sm:max-w-none"
            // Escape is for what the tabs show (a terminal will need it); the panel closes by its button.
            onEscapeKeyDown={(e) => e.preventDefault()}
            // Focus goes into what the selected tab shows once the sheet's
            // content is there (it mounts after the panel's own effects).
            onOpenAutoFocus={(e) => {
              e.preventDefault()
              if (focusContent(selectedId)) focusNext.current = null
            }}
            onCloseAutoFocus={(e) => {
              e.preventDefault()
              focusBack()
            }}
          >
            <SheetTitle className="sr-only">{t("tabPanel.label")}</SheetTitle>
            {body}
          </SheetContent>
        </Sheet>
      )}
      {keptTabs.map((tab) => {
        const { Content } = kindOf(tab)
        return createPortal(contentOf(tab, Content), nodeFor(tab.id), tab.id)
      })}
    </TabPanelContext.Provider>
  )
}

/** What had focus in a kept node when it was parked, to give it back if the node comes straight back. */
const parkedFocus = new WeakMap<HTMLElement, HTMLElement>()

/**
 * Puts a kept content's node here while this is shown, and back into the
 * holder after. Moving a node drops the focus inside it; when it comes back
 * while focus is nowhere (StrictMode runs the effect twice in development),
 * what had focus gets it again.
 */
function KeptSlot({ node, holder }: { node: HTMLDivElement; holder: React.RefObject<HTMLDivElement | null> }) {
  const slot = useRef<HTMLDivElement>(null)
  useLayoutEffect(() => {
    const park = holder.current
    slot.current?.appendChild(node)
    const focused = parkedFocus.get(node)
    parkedFocus.delete(node)
    const active = document.activeElement
    if (focused?.isConnected && node.contains(focused) && (!active || active === document.body)) focused.focus({ preventScroll: true })
    return () => {
      const inside = document.activeElement
      if (inside instanceof HTMLElement && node.contains(inside)) parkedFocus.set(node, inside)
      park?.appendChild(node)
    }
  }, [node, holder])
  return <div ref={slot} className="h-full min-h-0" />
}

/**
 * The row at the top of the panel, as high as the title row: the tabs
 * (scrolling sideways when they don't fit), "+", and at the far end
 * the full view's button and the button that hides the panel. In the full
 * view it spans the page: first the conversation's pinned tab (no close
 * button, no menu) and the button back to the split view, and at the far
 * end only the button that leaves the full view. The tabs follow the
 * WAI-ARIA tabs pattern: the arrow keys, Home and End move between them
 * (the pinned one included) and select, Delete closes one (not the pinned
 * one); the selected tab's close button is next in the Tab order. A tab's
 * menu (a right click, a long press, the context-menu key or Shift+F10)
 * reads it again (a Files or a file tab) or closes it or others, without
 * selecting it.
 */
function TabRow({
  row,
  selectedId,
  ids,
  onSelect,
  onClose,
  onMenu,
  onNew,
  pinned,
  onFullView,
  onRestore,
  onHide,
}: {
  row: PanelTab[]
  selectedId: string | null
  ids: { tab: (id: string) => string; content: (id: string) => string }
  onSelect: (id: string, focus: FocusTarget) => void
  onClose: (tab: PanelTab) => void
  onMenu: (action: TabMenuAction, tab: PanelTab) => void
  onNew: () => void
  /** In the full view: the conversation's pinned tab, by its title. Null outside it. */
  pinned: { title: string } | null
  /** Enters or leaves the full view; null where there is none (a phone). */
  onFullView: (() => void) | null
  /** Leaves the full view from the button after the pinned tab; null where there is none (the new session page). */
  onRestore: (() => void) | null
  onHide: () => void
}) {
  const { t } = useTranslation()
  const list = useRef<HTMLDivElement>(null)
  const fullView = pinned !== null
  // The ids the arrow keys go through: the pinned tab first.
  const keys = useMemo(() => (fullView ? [CONVERSATION_TAB, ...row.map((tab) => tab.id)] : row.map((tab) => tab.id)), [fullView, row])

  // Which ends have tabs scrolled out of sight: those ends fade out.
  const [edges, setEdges] = useState({ start: false, end: false })
  const measureEdges = useCallback(() => {
    const box = list.current
    if (!box) return
    const start = box.scrollLeft > 1
    const end = box.scrollLeft + box.clientWidth < box.scrollWidth - 1
    setEdges((e) => (e.start === start && e.end === end ? e : { start, end }))
  }, [])
  useEffect(() => {
    const box = list.current
    if (!box) return
    // Each element observed is measured once at first: a tab added or gone counts.
    const observer = new ResizeObserver(measureEdges)
    observer.observe(box)
    for (const tab of row) {
      const element = box.querySelector(`[data-tab="${CSS.escape(tab.id)}"]`)
      if (element) observer.observe(element)
    }
    return () => observer.disconnect()
  }, [row, measureEdges])

  // The selected tab scrolls into view.
  useLayoutEffect(() => {
    const box = list.current
    const tab = selectedId === null ? null : box?.querySelector<HTMLElement>(`[data-tab="${CSS.escape(selectedId)}"]`)
    if (!box || !tab) return
    if (tab.offsetLeft < box.scrollLeft) box.scrollLeft = tab.offsetLeft
    else if (tab.offsetLeft + tab.offsetWidth > box.scrollLeft + box.clientWidth) {
      box.scrollLeft = tab.offsetLeft + tab.offsetWidth - box.clientWidth
    }
  }, [selectedId])

  // The keyboard opens a tab's menu as a right click would, under the tab;
  // the browser's own event for the key (where it sends one) is let go.
  const keyMenu = useRef({ at: -Infinity, opening: false })
  const openMenu = (element: HTMLElement) => {
    const box = element.getBoundingClientRect()
    keyMenu.current = { at: performance.now(), opening: true }
    try {
      element.dispatchEvent(
        new MouseEvent("contextmenu", { bubbles: true, cancelable: true, button: 2, clientX: box.left, clientY: box.bottom }),
      )
    } finally {
      keyMenu.current.opening = false
    }
  }
  const onContextMenu = (event: React.MouseEvent) => {
    if (!keyMenu.current.opening && performance.now() - keyMenu.current.at < 1000) event.preventDefault()
  }
  // A menu's choice runs once the menu has gone (its focus scope with it),
  // focus first on the tab the menu was opened on: a dialog the choice asks
  // with gives focus back there on Cancel, and closing tabs then sends focus
  // where closing a tab does.
  const chosen = useRef<{ action: TabMenuAction; tab: PanelTab } | null>(null)
  const menuAction = (action: TabMenuAction, tab: PanelTab) => {
    chosen.current = { action, tab }
  }
  const onCloseAutoFocus = (event: Event, tab: PanelTab) => {
    event.preventDefault()
    document.getElementById(ids.tab(tab.id))?.focus({ preventScroll: true })
    const choice = chosen.current
    chosen.current = null
    if (choice) onMenu(choice.action, choice.tab)
  }
  // A pointer's own menu (a right click, a long press) comes after it is pressed.
  const onPointerDown = () => {
    keyMenu.current.at = -Infinity
  }
  // A right click doesn't focus the tab: the browser would scroll a tab
  // half out of sight into view, and the row would move under the menu.
  const onMouseDown = (event: React.MouseEvent) => {
    if (event.button === 2 || (event.button === 0 && event.ctrlKey)) event.preventDefault()
  }

  const onKeyDown = (event: ReactKeyboardEvent) => {
    const element = (event.target as HTMLElement).closest<HTMLElement>("[data-tab]")
    const at = keys.indexOf(element?.dataset.tab ?? "")
    if (at < 0 || !element) return
    const onPinned = keys[at] === CONVERSATION_TAB
    if (event.key === "ContextMenu" || (event.key === "F10" && event.shiftKey && !event.ctrlKey && !event.altKey && !event.metaKey)) {
      event.preventDefault()
      // The pinned tab has no menu.
      if (!onPinned) openMenu(element)
      return
    }
    let to: number
    switch (event.key) {
      case "ArrowRight":
        to = (at + 1) % keys.length
        break
      case "ArrowLeft":
        to = (at - 1 + keys.length) % keys.length
        break
      case "Home":
        to = 0
        break
      case "End":
        to = keys.length - 1
        break
      case "Delete": {
        event.preventDefault()
        // The pinned tab doesn't close.
        const tab = row.find((other) => other.id === keys[at])
        if (tab) onClose(tab)
        return
      }
      default:
        return
    }
    event.preventDefault()
    onSelect(keys[to]!, "tab")
  }

  const hideLabel = t("tabPanel.hide")
  const fullViewLabel = t(fullView ? "tabPanel.exitFullView" : "tabPanel.fullView")
  const iconButton = "text-muted-foreground hover:text-foreground"
  const pinnedSelected = selectedId === CONVERSATION_TAB
  return (
    <div className="flex h-12 shrink-0 items-center gap-1 px-3" data-tab-row>
      {/* The tablist holds the tabs only (by aria-owns); each tab's close
          button stays beside it in the row and in the Tab order. */}
      <div
        role="tablist"
        aria-label={t("tabPanel.label")}
        aria-orientation="horizontal"
        aria-owns={keys.map((id) => ids.tab(id)).join(" ") || undefined}
        className="sr-only"
      />
      {pinned && (
        <>
          {/* The conversation, pinned: one width, so what follows doesn't
              move as its title comes. It carries no mark of the session's state. */}
          <div
            role="presentation"
            data-tab={CONVERSATION_TAB}
            data-kind={CONVERSATION_TAB}
            onKeyDown={onKeyDown}
            className={cn(
              "relative flex h-8 w-40 shrink-0 items-center rounded-md text-sm",
              pinnedSelected ? "bg-muted text-foreground" : "text-muted-foreground hover:bg-muted/60 hover:text-foreground",
            )}
          >
            <button
              type="button"
              role="tab"
              id={ids.tab(CONVERSATION_TAB)}
              aria-selected={pinnedSelected}
              aria-controls={ids.content(CONVERSATION_TAB)}
              tabIndex={pinnedSelected ? 0 : -1}
              title={pinned.title}
              className="flex h-full min-w-0 flex-1 cursor-pointer items-center gap-1.5 rounded-md px-2.5 outline-none focus-visible:ring-2 focus-visible:ring-ring/50 focus-visible:ring-inset"
              onClick={() => onSelect(CONVERSATION_TAB, "content")}
            >
              <MessageSquareIcon className="size-3.5 shrink-0" aria-hidden />
              <span className="min-w-0 flex-1 truncate text-left">{pinned.title}</span>
            </button>
          </div>
          {/* The new session page's row has none: a line stands in its room, parting the
              pinned tab from the others, so the tabs after it don't move when the first
              message makes the page its session's full view. */}
          {!onRestore && (
            <span className="flex size-7 shrink-0 items-center" aria-hidden data-restore-room>
              {/* Midway between the two tabs, on a whole pixel. */}
              <span className="ml-3.5 h-4 w-px bg-border" />
            </span>
          )}
          {onRestore && (
            <Tooltip>
              <TooltipTrigger asChild>
                <Button
                  variant="ghost"
                  size="icon-sm"
                  className={iconButton}
                  aria-label={t("tabPanel.restoreSplit")}
                  onClick={onRestore}
                  data-restore-split
                >
                  <ChevronRightIcon />
                </Button>
              </TooltipTrigger>
              <TooltipContent side="bottom">{t("tabPanel.restoreSplit")}</TooltipContent>
            </Tooltip>
          )}
        </>
      )}
      <div
        ref={list}
        // No scrollbar: the faded edges say there is more, and a wheel scrolls it.
        className="no-scrollbar relative flex min-w-0 items-center gap-0.5 overflow-x-auto"
        style={
          edges.start || edges.end
            ? {
                maskImage: `linear-gradient(to right, ${edges.start ? "transparent" : "black"}, black 1.5rem, black calc(100% - 1.5rem), ${edges.end ? "transparent" : "black"})`,
              }
            : undefined
        }
        onScroll={measureEdges}
        onKeyDown={onKeyDown}
        onPointerDown={onPointerDown}
        onMouseDown={onMouseDown}
        // A wheel scrolls the row sideways.
        onWheel={(e) => {
          if (e.deltaX === 0 && e.deltaY !== 0) e.currentTarget.scrollLeft += e.deltaY
        }}
      >
        {row.map((tab, index) => {
          const kind = kindOf(tab)
          const title = kind.title(tab, t)
          const selected = tab.id === selectedId
          const closeLabel = t("tabPanel.close", { name: title })
          return (
            <ContextMenu key={tab.id}>
              <ContextMenuTrigger asChild onContextMenu={onContextMenu}>
                <div
                  role="presentation"
                  data-tab={tab.id}
                  data-kind={tab.kind}
                  className={cn(
                    // A kind whose title changes by itself (a terminal's) has one width, so nothing after it moves.
                    "group/tab relative flex h-8 shrink-0 items-center rounded-md text-sm",
                    kind.fixedWidth?.(tab) ? "w-40" : "max-w-40",
                    selected
                      ? "bg-muted text-foreground"
                      : // Its menu open, it looks pointed at.
                        "text-muted-foreground hover:bg-muted/60 hover:text-foreground data-[state=open]:bg-muted/60 data-[state=open]:text-foreground",
                  )}
                >
                  <button
                    type="button"
                    role="tab"
                    id={ids.tab(tab.id)}
                    aria-selected={selected}
                    aria-controls={selected || kind.keepMounted ? ids.content(tab.id) : undefined}
                    tabIndex={selected ? 0 : -1}
                    title={title}
                    // It takes the room a fixed-width tab has left, so the close button stays at the tab's end whatever the title.
                    className="flex h-full min-w-0 flex-1 cursor-pointer items-center gap-1.5 rounded-md pr-1 pl-2.5 outline-none focus-visible:ring-2 focus-visible:ring-ring/50 focus-visible:ring-inset"
                    onClick={() => onSelect(tab.id, "content")}
                  >
                    <kind.Icon tab={tab} />
                    <span className="min-w-0 truncate">{title}</span>
                  </button>
                  <button
                    type="button"
                    aria-label={closeLabel}
                    title={closeLabel}
                    tabIndex={selected ? 0 : -1}
                    className={cn(
                      "mr-1 flex size-5 shrink-0 cursor-pointer items-center justify-center rounded-sm text-muted-foreground outline-none hover:bg-foreground/10 hover:text-foreground focus-visible:ring-2 focus-visible:ring-ring/50 focus-visible:ring-inset",
                      // Always there, seen on the selected tab or pointed at: the title doesn't move.
                      !selected &&
                        "opacity-0 group-hover/tab:opacity-100 group-data-[state=open]/tab:opacity-100 focus-visible:opacity-100 [@media(hover:none)]:opacity-100",
                    )}
                    onClick={() => onClose(tab)}
                  >
                    <XIcon className="size-3.5" aria-hidden />
                  </button>
                </div>
              </ContextMenuTrigger>
              <ContextMenuContent
                className="w-auto min-w-48"
                aria-label={t("tabPanel.menu.label", { name: title })}
                onCloseAutoFocus={(event) => onCloseAutoFocus(event, tab)}
                data-tab-menu={tab.id}
              >
                {kind.refresh && (
                  <ContextMenuItem onSelect={() => menuAction("refresh", tab)} data-tab-menu-item="refresh">
                    <RefreshCwIcon />
                    {t("tabPanel.menu.refresh")}
                  </ContextMenuItem>
                )}
                {/* Not there yet: choosing it only closes the menu. */}
                <ContextMenuItem data-tab-menu-item="pin">
                  <PinIcon />
                  {t("tabPanel.menu.pin")}
                </ContextMenuItem>
                <ContextMenuSeparator />
                <ContextMenuItem onSelect={() => menuAction("close", tab)} data-tab-menu-item="close">
                  <XIcon />
                  {t("tabPanel.menu.close")}
                </ContextMenuItem>
                <ContextMenuItem disabled={row.length < 2} onSelect={() => menuAction("closeOthers", tab)} data-tab-menu-item="closeOthers">
                  <XIcon />
                  {t("tabPanel.menu.closeOthers")}
                </ContextMenuItem>
                <ContextMenuItem
                  disabled={index === row.length - 1}
                  onSelect={() => menuAction("closeRight", tab)}
                  data-tab-menu-item="closeRight"
                >
                  <XIcon />
                  {t("tabPanel.menu.closeRight")}
                </ContextMenuItem>
                <ContextMenuItem onSelect={() => menuAction("closeAll", tab)} data-tab-menu-item="closeAll">
                  <XIcon />
                  {t("tabPanel.menu.closeAll")}
                </ContextMenuItem>
              </ContextMenuContent>
            </ContextMenu>
          )
        })}
      </div>
      <Tooltip>
        <TooltipTrigger asChild>
          <Button
            variant="ghost"
            size="icon-sm"
            className={iconButton}
            aria-label={t("tabPanel.newTab")}
            onClick={onNew}
            data-new-tab-button
          >
            <PlusIcon />
          </Button>
        </TooltipTrigger>
        <TooltipContent side="bottom">{t("tabPanel.newTab")}</TooltipContent>
      </Tooltip>
      <div className="ml-auto flex shrink-0 items-center gap-0.5">
        {onFullView && (
          <Tooltip>
            <TooltipTrigger asChild>
              {/* One element in and out of the full view, so focus stays on it. In the
                  full view it says what it does in words, at the row's right end. */}
              <Button
                variant="ghost"
                size={fullView ? "sm" : "icon-sm"}
                className={iconButton}
                aria-label={fullViewLabel}
                onClick={onFullView}
                data-full-view-button
              >
                {fullView ? <ShrinkIcon /> : <ExpandIcon />}
                {fullView && <span aria-hidden>{fullViewLabel}</span>}
              </Button>
            </TooltipTrigger>
            {!fullView && <TooltipContent side="bottom">{fullViewLabel}</TooltipContent>}
          </Tooltip>
        )}
        {/* Not in the full view, which its own buttons leave. */}
        {!fullView && (
        <Tooltip>
          <TooltipTrigger asChild>
            <Button
              variant="ghost"
              size="icon-sm"
              className={iconButton}
              aria-label={hideLabel}
              aria-keyshortcuts="Control+`"
              onClick={onHide}
              data-tab-panel-hide
            >
              <PanelRightCloseIcon />
            </Button>
          </TooltipTrigger>
          <TooltipContent side="bottom">{t("tabPanel.withShortcut", { action: hideLabel, shortcut: SHORTCUT })}</TooltipContent>
        </Tooltip>
        )}
      </div>
    </div>
  )
}

/**
 * The button at the end of the session's title row that shows the panel.
 * While the panel is shown beside the conversation the panel's own row
 * has the button (at the same place on the screen when it was last); on a
 * phone the sheet covers this one.
 */
export function TabPanelToggle() {
  const { t } = useTranslation()
  const panel = useTabPanel()
  const mobile = useIsMobile()
  // The new session page's panel shows with its tabs, but on a phone.
  if (!panel || (panel.shown && !mobile) || (panel.form === "new" && !mobile)) return null
  const { toggle, shown, takeToggle } = panel
  const label = t("tabPanel.show")
  return (
    <Tooltip>
      <TooltipTrigger asChild>
        <Button
          ref={takeToggle}
          variant="ghost"
          size="icon-sm"
          aria-label={label}
          aria-expanded={shown}
          aria-keyshortcuts="Control+`"
          onClick={toggle}
          data-tab-panel-toggle
        >
          <PanelRightOpenIcon />
        </Button>
      </TooltipTrigger>
      <TooltipContent side="bottom">{t("tabPanel.withShortcut", { action: label, shortcut: SHORTCUT })}</TooltipContent>
    </Tooltip>
  )
}
