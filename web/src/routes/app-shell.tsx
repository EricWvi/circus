import { useEffect, useRef, useState, type CSSProperties, type ReactNode } from "react"
import { matchPath, Outlet, useLocation, useMatch, useSearchParams } from "react-router"

import { useCurrentUser, useSessionList } from "@/api/hooks"
import { keepSidebarFor, useNewSessionPanel, usePanelSidebar } from "@/components/library/panel-sidebar"
import { useLibraryItem } from "@/api/library-hooks"
import { FolderTree } from "@/components/library/folder-tree"
import { NavDrawer } from "@/components/nav/nav-drawer"
import { NavRail } from "@/components/nav/nav-rail"
import { sectionOf, sidebarOf, type SectionSidebar } from "@/components/nav/sections"
import { SessionsSidebar } from "@/components/nav/sessions-sidebar"
import { SidebarResizeHandle } from "@/components/nav/sidebar-resize"
import { useSidebarWidth } from "@/components/nav/sidebar-width"
import { NotificationSheet } from "@/components/notification-center"
import { NoticeProvider, NoticeStrip } from "@/components/notices"
import { NewProjectDialogProvider } from "@/components/projects/new-project-dialog"
import { Sidebar, SidebarInset, SidebarProvider, useSidebar } from "@/components/ui/sidebar"
import { keepSidebarState, keptSidebarState } from "@/lib/sidebar-state"
import { useIsMobile } from "@/hooks/use-mobile"
import { LibraryUploadsProvider } from "@/state/library-uploads-provider"
import { OutboxProvider } from "@/state/outbox-provider"

/**
 * The layout around every signed-in page: the icon rail at the far left,
 * the open section's sidebar beside it when the page has one, then the
 * page. On a phone the rail and the sidebar are in a drawer.
 */
export function AppShell() {
  const { user } = useCurrentUser()
  const sidebar = useSectionSidebar()
  const sidebarWidth = useSidebarWidth()
  const sidebarOpen = useSidebarOpen()

  // Keyed by user, so nothing of the previous user's messages or uploads survives.
  return (
    <OutboxProvider key={user?.userId ?? ""}>
      <LibraryUploadsProvider>
        <NoticeProvider>
          <SidebarProvider
            className="h-svh"
            style={{ "--sidebar-width": `${sidebarWidth.width}px`, "--sidebar-left": `${RAIL_WIDTH}px` } as CSSProperties}
            // Where there is no sidebar, its toggle and shortcut leave the Sessions sidebar's state alone.
            desktopToggle={sidebar !== undefined}
            open={sidebarOpen.open}
            onOpenChange={sidebarOpen.change}
            data-instant={sidebarOpen.instant || undefined}
          >
            <NewProjectDialogProvider>
              <Navigation sidebar={sidebar} width={sidebarWidth}>
                <SidebarInset className="min-h-0 overflow-hidden outline-none">
                  <NoticeStrip />
                  <div className="min-h-0 flex-1">
                    <Outlet />
                  </div>
                </SidebarInset>
              </Navigation>
            </NewProjectDialogProvider>
          </SidebarProvider>
        </NoticeProvider>
      </LibraryUploadsProvider>
    </OutboxProvider>
  )
}

/**
 * Whether the sidebar is shown on a wide screen: the user's own setting
 * (its button, ⌘B, keeping the floating sidebar open), and on a session's
 * page collapsed too while the session's tab panel shows, unless the
 * session keeps it. Beside a shown panel the button and shortcut set and
 * clear the session's flag instead of the user's setting (see `change`):
 * the automatic collapse never writes the user's setting. `instant`: the page
 * changed to another session or page, or the session's panel was shown or
 * hidden, so the sidebar takes its state at once, without its animation
 * (the user's own toggling keeps it).
 */
function useSidebarOpen() {
  // A session's page, or a project's new session page with its draft's panel.
  const newSessionPanel = useNewSessionPanel(useMatch("/p/:projectId/new")?.params.projectId)
  const sessionId = useMatch("/p/:projectId/s/:sessionId")?.params.sessionId ?? newSessionPanel
  const isMobile = useIsMobile()
  // What the user chose last: a reload finds it.
  const [userOpen, setUserOpen] = useState(keptSidebarState)
  const panel = usePanelSidebar(sessionId)
  const byPanel = !isMobile && panel.shown && !panel.keepSidebar
  const panelDecides = sessionId !== undefined && !isMobile && panel.shown
  const keepUser = (open: boolean) => {
    setUserOpen(open)
    keepSidebarState(open)
  }
  const [page, setPage] = useState(sessionId)
  const [instant, setInstant] = useState(false)
  if (page !== sessionId) {
    setPage(sessionId)
    setInstant(true)
  }
  // The panel showing or hiding moves the sidebar at once too: the panel
  // takes its room in one frame, and a sidebar that slid away meanwhile
  // would squeeze the conversation first and widen it after, wrapping its
  // text twice.
  const [panelShown, setPanelShown] = useState(panel.shown)
  if (panelShown !== panel.shown) {
    setPanelShown(panel.shown)
    setInstant(true)
  }
  useEffect(() => {
    if (!instant) return
    const frame = requestAnimationFrame(() => setInstant(false))
    return () => cancelAnimationFrame(frame)
  }, [instant])
  return {
    open: userOpen && !byPanel,
    instant,
    change: (open: boolean) => {
      // Beside a session's shown panel, the sidebar's button and shortcut
      // decide whether this session's panel collapses it: opening sets the
      // session's flag, collapsing clears it (the panel collapses it
      // again). The user's own setting is "shown" either way.
      if (panelDecides) {
        keepSidebarFor(sessionId, open)
        if (!userOpen) keepUser(true)
        return
      }
      keepUser(open)
    },
  }
}

/**
 * The sidebar the open page has beside the rail. A Library link to an item
 * that is gone or is a file has none once that is known: the page says so.
 */
function useSectionSidebar(): SectionSidebar | undefined {
  const { pathname } = useLocation()
  const route = sidebarOf(pathname)
  const folderId = route?.kind === "folder" ? route.itemId : ""
  const item = useLibraryItem(folderId, { enabled: folderId !== "" })
  const notFolder = item.isError || (item.data !== undefined && item.data.kind !== "folder")
  return route?.kind === "folder" && notFolder ? undefined : route
}

/** The rail and the section's sidebar (or the phone's drawer holding both), before the page. */
function Navigation({
  sidebar,
  width,
  children,
}: {
  sidebar: SectionSidebar | undefined
  width: ReturnType<typeof useSidebarWidth>
  children: ReactNode
}) {
  const { pathname, search } = useLocation()
  const [params] = useSearchParams()
  const { isMobile, open } = useSidebar()
  const sessionId = useMatch("/p/:projectId/s/:sessionId")?.params.sessionId
  const projectNewSession = useMatch("/p/:projectId/new")?.params.projectId
  const projectSessions = useMatch("/p/:projectId/sessions")?.params.projectId
  const projectSettings = useMatch("/p/:projectId/settings")?.params.projectId
  const projectLedger = useMatch("/p/:projectId/ledger/*")?.params.projectId
  const projectIssues = useMatch("/p/:projectId/issues/*")?.params.projectId
  const projectMemory = useMatch("/p/:projectId/memory/*")?.params.projectId
  const section = sectionOf(pathname)
  const peek = usePeek(!isMobile && sidebar !== undefined && !open)

  // The Sessions icon brings the user back to the Sessions page they left,
  // or home when that was a session since deleted or archived.
  const here = pathname + search
  const [lastSessionsPage, setLastSessionsPage] = useState(section === "sessions" ? here : "/")
  if (section === "sessions" && lastSessionsPage !== here) setLastSessionsPage(here)
  const sessionList = useSessionList()
  const lastSession = matchPath("/p/:projectId/s/:sessionId", lastSessionsPage.split("?")[0]!)?.params.sessionId
  const sessionGone =
    lastSession !== undefined && sessionList.data !== undefined && !sessionList.data.some((s) => s.sessionId === lastSession)
  const sessionsTo = sessionGone ? "/" : lastSessionsPage

  const sessions = (
    <SessionsSidebar
      activeSessionId={sessionId}
      activeProjectId={
        projectNewSession ?? projectSessions ?? projectSettings ?? projectLedger ?? projectIssues ?? projectMemory
      }
      newSessionOpen={projectNewSession !== undefined}
    />
  )
  const folder = sidebar?.kind === "folder" && (
    <FolderTree key={sidebar.itemId} itemId={sidebar.itemId} directory={params.get("dir") ?? ""} />
  )

  return (
    <>
      {isMobile ? (
        <>
          <NavDrawer
            current={section}
            sessionsTo={sessionsTo}
            panels={{ sessions, library: folder || undefined }}
          />
          <NotificationSheet />
        </>
      ) : (
        <>
          <NavRail
            current={section}
            sessionsTo={sessionsTo}
            peek={
              peek.enabled
                ? { section: sidebar?.kind === "folder" ? "library" : "sessions", enter: peek.enter, leave: peek.leave }
                : undefined
            }
            className="relative z-40 hidden md:flex"
          />
          {sidebar && (
            <Sidebar collapsible="offcanvas" peek={peek.shown} onPointerEnter={peek.enter} onPointerLeave={peek.leave}>
              {sidebar.kind === "sessions" ? sessions : folder}
              {open && <SidebarResizeHandle width={width.width} left={RAIL_WIDTH} onChange={width.change} />}
            </Sidebar>
          )}
        </>
      )}
      {children}
    </>
  )
}

/** The icon rail's width: where the sidebar beside it starts. */
const RAIL_WIDTH = 44

/** How long the pointer may be off both the icon and the sidebar before a peeking sidebar hides. */
export const PEEK_HIDE_MS = 200

/**
 * Whether a hidden sidebar shows over the page: while the pointer is on its
 * section's icon in the rail or on the sidebar itself, and a moment after,
 * so the pointer can cross from one to the other.
 */
function usePeek(enabled: boolean) {
  const [shown, setShown] = useState(false)
  // Each time the sidebar is hidden, it starts out not shown.
  const [wasEnabled, setWasEnabled] = useState(enabled)
  if (wasEnabled !== enabled) {
    setWasEnabled(enabled)
    setShown(false)
  }
  const timer = useRef<ReturnType<typeof setTimeout>>(undefined)
  useEffect(() => () => clearTimeout(timer.current), [])
  return {
    enabled,
    shown: enabled && shown,
    enter: () => {
      clearTimeout(timer.current)
      if (enabled) setShown(true)
    },
    leave: () => {
      clearTimeout(timer.current)
      timer.current = setTimeout(() => setShown(false), PEEK_HIDE_MS)
    },
  }
}
