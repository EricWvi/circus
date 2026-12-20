import { useState, type ReactNode } from "react"
import { Link } from "react-router"
import { ChevronRightIcon, LayoutDashboardIcon, PlusIcon } from "lucide-react"
import { useTranslation } from "react-i18next"

import { useProjects, useSessionList } from "@/api/hooks"
import type { SessionSummary } from "@/api/types"
import { useOpenNewProject } from "@/components/projects/new-project-context"
import { StatusDot, UnreadDot, WorkspaceMark } from "@/components/status-dot"
import { Collapsible, CollapsibleContent, CollapsibleTrigger } from "@/components/ui/collapsible"
import {
  SidebarContent,
  SidebarGroup,
  SidebarGroupAction,
  SidebarGroupLabel,
  SidebarMenu,
  SidebarMenuButton,
  SidebarMenuItem,
  SidebarMenuSkeleton,
  SidebarMenuSub,
  SidebarMenuSubButton,
  SidebarMenuSubItem,
  useSidebar,
} from "@/components/ui/sidebar"
import { listStateLabel } from "@/lib/session-state"
import { sessionTitle } from "@/lib/title"
import { buildTree, projectPath, sessionPath, type ProjectNode } from "@/lib/tree"
import { cn } from "@/lib/utils"

import { SidebarTop } from "./sidebar-top"
import { rowStates } from "./styles"

/** The most sessions a project shows in the sidebar; its page lists them all. */
export const SIDEBAR_SESSIONS = 10

/**
 * A project's sessions in the sidebar: the latest `SIDEBAR_SESSIONS`, and
 * after them the open session when it is not among them (and not
 * archived, so in `sessions`), so the sidebar still shows where the user is.
 */
function shownSessions(sessions: SessionSummary[], activeSessionId: string | undefined): SessionSummary[] {
  const shown = sessions.slice(0, SIDEBAR_SESSIONS)
  if (activeSessionId === undefined || shown.some((s) => s.sessionId === activeSessionId)) return shown
  const active = sessions.find((s) => s.sessionId === activeSessionId)
  return active ? [...shown, active] : shown
}


/**
 * The Sessions section's sidebar: the brand, search and hide, then the projects with their
 * latest sessions, then a new project. Its header and content, for the
 * sidebar beside the rail or the phone's drawer to hold.
 */
export function SessionsSidebar({
  activeSessionId,
  activeProjectId,
}: {
  activeSessionId?: string
  /** The project whose own page (home, settings, ledger, issues or memory) is open. */
  activeProjectId?: string
}) {
  const { t } = useTranslation()
  const openNewProject = useOpenNewProject()
  const { isMobile, setOpenMobile } = useSidebar()
  const projects = useProjects()
  const sessions = useSessionList()
  const tree = projects.data && sessions.data ? buildTree(projects.data, sessions.data) : null
  // Only a failed first load shows an error; a failed refetch keeps the list.
  const loadFailed = (projects.isError && !projects.data) || (sessions.isError && !sessions.data)

  return (
    <>
      <SidebarTop />

      <SidebarContent>
        <SidebarGroup>
          {/* A new project from the heading too: its button shows while the heading is hovered or focused (always on touch screens). */}
          <div className="group/label relative">
            <SidebarGroupLabel>{t("sidebar.projects")}</SidebarGroupLabel>
            <SidebarGroupAction
              aria-label={t("projects.newProject")}
              title={t("projects.newProject")}
              className={`top-1.5 right-1.5 text-muted-foreground hover:text-sidebar-foreground md:opacity-0 md:group-hover/label:opacity-100 md:focus-visible:opacity-100 ${rowStates}`}
              onClick={() => {
                if (isMobile) setOpenMobile(false)
                openNewProject()
              }}
            >
              <PlusIcon />
            </SidebarGroupAction>
          </div>
          <SidebarMenu>
            {tree?.map((node) => (
              <ProjectGroup
                key={node.project.projectId}
                node={node}
                activeSessionId={activeSessionId}
                active={node.project.projectId === activeProjectId}
              />
            ))}
            {!tree && !loadFailed && (
              <>
                <SidebarMenuSkeleton />
                <SidebarMenuSkeleton />
                <SidebarMenuSkeleton />
              </>
            )}
            {loadFailed && (
              <li className="px-2 py-1 text-xs text-muted-foreground">{t("sidebar.projectsLoadFailed")}</li>
            )}
            <SidebarMenuItem>
              <SidebarMenuButton
                className={`text-muted-foreground ${rowStates}`}
                onClick={() => {
                  if (isMobile) setOpenMobile(false)
                  openNewProject()
                }}
              >
                <PlusIcon />
                <span>{t("projects.newProject")}</span>
              </SidebarMenuButton>
            </SidebarMenuItem>
          </SidebarMenu>
        </SidebarGroup>
      </SidebarContent>
    </>
  )
}

function ProjectGroup({
  node: { project, sessions },
  activeSessionId,
  active,
}: {
  node: ProjectNode
  activeSessionId?: string
  active: boolean
}) {
  const { t } = useTranslation()
  const [open, setOpen] = useState(true)
  const { isMobile, setOpenMobile } = useSidebar()
  // Collapsed, its name says when one of its sessions is unread.
  const unread = sessions.some((s) => s.unread)

  // The row folds the project open or shut; the icon at its end opens the
  // project's page, from which its sessions, Ledger, issues and memory go.
  return (
    <Collapsible asChild open={open} onOpenChange={setOpen} className="group/collapsible">
      <SidebarMenuItem>
        <CollapsibleTrigger asChild>
          <SidebarMenuButton isActive={active} className={cn("pr-8", rowStates)}>
            <ChevronRightIcon className="text-muted-foreground transition-transform group-data-[state=open]/collapsible:rotate-90" />
            <span className={cn("flex-1 truncate", !open && unread && "font-semibold")} data-project-unread={(!open && unread) || undefined}>
              {project.name}
            </span>
          </SidebarMenuButton>
        </CollapsibleTrigger>
        {/*
          The project's page, quietly: shown while the row is hovered or
          focused (always on touch screens, and while one of its pages is open).
        */}
        <div
          className={cn(
            "absolute top-1.5 right-1.5 flex items-center group-data-[collapsible=icon]:hidden",
            !active &&
              "md:opacity-0 md:peer-hover/menu-button:opacity-100 md:peer-focus-visible/menu-button:opacity-100 md:focus-within:opacity-100 md:hover:opacity-100",
          )}
        >
          <ProjectAction
            to={projectPath(project.projectId)}
            label={t("sidebar.openProject", { name: project.name })}
            title={t("sidebar.projectPage")}
            active={active}
          >
            <LayoutDashboardIcon />
          </ProjectAction>
        </div>
        <CollapsibleContent>
          <SidebarMenuSub className="mr-0 pr-0">
            {sessions.length === 0 && (
              <li className="px-2 py-1 text-xs text-muted-foreground">{t("sidebar.noActiveSessions")}</li>
            )}
            {shownSessions(sessions, activeSessionId).map((session) => (
              <SidebarMenuSubItem key={session.sessionId}>
                <SidebarMenuSubButton
                  asChild
                  isActive={session.sessionId === activeSessionId}
                  className={`h-8 ${rowStates}`}
                >
                  <Link
                    to={sessionPath(session)}
                    onClick={() => isMobile && setOpenMobile(false)}
                    aria-current={session.sessionId === activeSessionId ? "page" : undefined}
                  >
                    <StatusDot state={session.state} />
                    <span className={cn("min-w-0 flex-1 truncate", session.unread && "font-semibold")}>
                      {sessionTitle(session.title)}
                    </span>
                    <WorkspaceMark workspace={session.workspace} state={session.state} />
                    {session.unread && <UnreadDot />}
                    {/* Only the dot tells a state here, but one that waits for the user says so in words. */}
                    {listStateLabel(session.state) === "needsYou" && (
                      <span className="shrink-0 text-xs" data-state-label="needsYou">
                        {t("sessionList.states.needsYou")}
                      </span>
                    )}
                  </Link>
                </SidebarMenuSubButton>
              </SidebarMenuSubItem>
            ))}
            {sessions.length > SIDEBAR_SESSIONS && (
              <SidebarMenuSubItem>
                <SidebarMenuSubButton asChild className={`h-8 text-muted-foreground ${rowStates}`}>
                  <Link to={projectPath(project.projectId)} onClick={() => isMobile && setOpenMobile(false)}>
                    <span className="min-w-0 flex-1 truncate">{t("sidebar.allSessions")}</span>
                  </Link>
                </SidebarMenuSubButton>
              </SidebarMenuSubItem>
            )}
          </SidebarMenuSub>
        </CollapsibleContent>
      </SidebarMenuItem>
    </Collapsible>
  )
}

/** A small link at the end of a project's row, styled as a sidebar row action. */
function ProjectAction({
  to,
  label,
  title,
  active,
  children,
}: {
  to: string
  label: string
  title: string
  active: boolean
  children: ReactNode
}) {
  const { isMobile, setOpenMobile } = useSidebar()
  return (
    <Link
      to={to}
      data-sidebar="menu-action"
      aria-label={label}
      title={title}
      aria-current={active ? "page" : undefined}
      onClick={() => isMobile && setOpenMobile(false)}
      className={cn(
        "relative flex aspect-square w-5 items-center justify-center rounded-md p-0 text-muted-foreground ring-sidebar-ring outline-hidden after:absolute after:-inset-1 hover:text-sidebar-foreground focus-visible:ring-2 md:after:hidden [&>svg]:size-4 [&>svg]:shrink-0",
        rowStates,
        active && "bg-sidebar-foreground/10 text-sidebar-foreground",
      )}
    >
      {children}
    </Link>
  )
}
