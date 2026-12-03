import { useState, type CSSProperties, type ReactNode } from "react"
import { matchPath, Outlet, useLocation, useMatch, useSearchParams } from "react-router"

import { useCurrentUser, useSessionList } from "@/api/hooks"
import { useLibraryItem } from "@/api/library-hooks"
import { FolderTree } from "@/components/library/folder-tree"
import { NavDrawer } from "@/components/nav/nav-drawer"
import { NavRail } from "@/components/nav/nav-rail"
import { SectionSidebarContext, sectionOf, sidebarOf, type SectionSidebar } from "@/components/nav/sections"
import { SessionsSidebar } from "@/components/nav/sessions-sidebar"
import { NoticeProvider, NoticeStrip } from "@/components/notices"
import { NewProjectDialogProvider } from "@/components/projects/new-project-dialog"
import { Sidebar, SidebarInset, SidebarProvider, useSidebar } from "@/components/ui/sidebar"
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

  // Keyed by user, so nothing of the previous user's messages or uploads survives.
  return (
    <OutboxProvider key={user?.userId ?? ""}>
      <LibraryUploadsProvider>
        <NoticeProvider>
          <SidebarProvider
            className="h-svh"
            style={{ "--sidebar-width": "18rem", "--sidebar-left": "2.75rem" } as CSSProperties}
            // Where there is no sidebar, its toggle and shortcut leave the Sessions sidebar's state alone.
            desktopToggle={sidebar !== undefined}
          >
            <NewProjectDialogProvider>
              <Navigation sidebar={sidebar}>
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
function Navigation({ sidebar, children }: { sidebar: SectionSidebar | undefined; children: ReactNode }) {
  const { pathname, search } = useLocation()
  const [params] = useSearchParams()
  const { isMobile } = useSidebar()
  const sessionId = useMatch("/p/:projectId/s/:sessionId")?.params.sessionId
  const projectHome = useMatch("/p/:projectId")?.params.projectId
  const projectSettings = useMatch("/p/:projectId/settings")?.params.projectId
  const projectLedger = useMatch("/p/:projectId/ledger/*")?.params.projectId
  const section = sectionOf(pathname)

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
      activeProjectId={projectHome ?? projectSettings ?? projectLedger}
      ledgerProjectId={projectLedger}
    />
  )
  const folder = sidebar?.kind === "folder" && (
    <FolderTree key={sidebar.itemId} itemId={sidebar.itemId} directory={params.get("dir") ?? ""} />
  )

  return (
    <SectionSidebarContext.Provider value={sidebar !== undefined}>
      {isMobile ? (
        <NavDrawer
          current={section}
          sessionsTo={sessionsTo}
          panels={{ sessions, library: folder || undefined }}
        />
      ) : (
        <>
          <NavRail current={section} sessionsTo={sessionsTo} className="relative z-20 hidden md:flex" />
          {sidebar && <Sidebar collapsible="offcanvas">{sidebar.kind === "sessions" ? sessions : folder}</Sidebar>}
        </>
      )}
      {children}
    </SectionSidebarContext.Provider>
  )
}
