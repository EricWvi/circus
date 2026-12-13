import { useState, type ReactNode } from "react"
import { Link } from "react-router"
import { BookOpenIcon, BrainIcon, ChevronRightIcon, CircleDotIcon, PlusIcon } from "lucide-react"
import { useTranslation } from "react-i18next"

import { useProjects, useSessionList } from "@/api/hooks"
import type { SessionSummary } from "@/api/types"
import { useOpenNewProject } from "@/components/projects/new-project-context"
import { StatusDot, UnreadDot, WorkspaceMark } from "@/components/status-dot"
import { Collapsible, CollapsibleContent, CollapsibleTrigger } from "@/components/ui/collapsible"
import {
  SidebarContent,
  SidebarGroup,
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
import { rollupState } from "@/lib/status"
import { formatRelative } from "@/lib/time"
import { sessionTitle } from "@/lib/title"
import { buildTree, issuesPath, ledgerPath, memoryPath, projectPath, sessionPath, type ProjectNode } from "@/lib/tree"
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
  ledgerProjectId,
  issuesProjectId,
  memoryProjectId,
}: {
  activeSessionId?: string
  /** The project whose own page (home, settings, ledger, issues or memory) is open. */
  activeProjectId?: string
  /** The project whose ledger is open. */
  ledgerProjectId?: string
  /** The project whose issues are open. */
  issuesProjectId?: string
  /** The project whose memory is open. */
  memoryProjectId?: string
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
          <SidebarGroupLabel>{t("sidebar.projects")}</SidebarGroupLabel>
          <SidebarMenu>
            {tree?.map((node) => (
              <ProjectGroup
                key={node.project.projectId}
                node={node}
                activeSessionId={activeSessionId}
                active={node.project.projectId === activeProjectId}
                ledgerActive={node.project.projectId === ledgerProjectId}
                issuesActive={node.project.projectId === issuesProjectId}
                memoryActive={node.project.projectId === memoryProjectId}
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
  ledgerActive,
  issuesActive,
  memoryActive,
}: {
  node: ProjectNode
  activeSessionId?: string
  active: boolean
  ledgerActive: boolean
  issuesActive: boolean
  memoryActive: boolean
}) {
  const { t } = useTranslation()
  const [open, setOpen] = useState(true)
  const { isMobile, setOpenMobile } = useSidebar()
  const rollup = rollupState(sessions)
  // Collapsed, its name says when one of its sessions is unread.
  const unread = sessions.some((s) => s.unread)

  // The name opens the project's page (and expands it); the chevron only
  // toggles, so it sits on top of the row as its own button.
  return (
    <Collapsible asChild open={open} onOpenChange={setOpen} className="group/collapsible">
      <SidebarMenuItem>
        <SidebarMenuButton asChild isActive={active} className={cn("pl-8", project.ledgerAndIssues && "group-has-data-[sidebar=menu-action]/menu-item:pr-20", rowStates)}>
          <Link
            to={projectPath(project.projectId)}
            aria-current={active ? "page" : undefined}
            onClick={() => {
              setOpen(true)
              if (isMobile) setOpenMobile(false)
            }}
          >
            <span className={cn("flex-1 truncate", !open && unread && "font-semibold")} data-project-unread={(!open && unread) || undefined}>
              {project.name}
            </span>
            {!open && rollup && (
              <span className="flex items-center" title={t(`status.${rollup}`)}>
                <StatusDot state={rollup} />
              </span>
            )}
          </Link>
        </SidebarMenuButton>
        {/*
          The issues, the memory and the ledger (when the project keeps one), quietly:
          shown while the row is hovered or focused (always on touch
          screens, and while one of them is open).
        */}
        <div
          className={cn(
            "absolute top-1.5 right-1.5 flex items-center gap-1 group-data-[collapsible=icon]:hidden",
            !ledgerActive &&
              !issuesActive &&
              !memoryActive &&
              "md:opacity-0 md:peer-hover/menu-button:opacity-100 md:peer-focus-visible/menu-button:opacity-100 md:focus-within:opacity-100 md:hover:opacity-100",
          )}
        >
          {project.ledgerAndIssues && (
            <ProjectAction
              to={issuesPath(project.projectId)}
              label={t("issues.issuesOf", { name: project.name })}
              title={t("issues.title")}
              active={issuesActive}
            >
              <CircleDotIcon />
            </ProjectAction>
          )}
          <ProjectAction
            to={memoryPath(project.projectId)}
            label={t("memory.memoryOf", { name: project.name })}
            title={t("memory.title")}
            active={memoryActive}
          >
            <BrainIcon />
          </ProjectAction>
          {project.ledgerAndIssues && (
            <ProjectAction
              to={ledgerPath(project.projectId)}
              label={t("ledger.ledgerOf", { name: project.name })}
              title={t("ledger.title")}
              active={ledgerActive}
            >
              <BookOpenIcon />
            </ProjectAction>
          )}
        </div>
        <CollapsibleTrigger asChild>
          <button
            type="button"
            aria-label={t(open ? "sidebar.collapseProject" : "sidebar.expandProject", {
              name: project.name,
            })}
            className="absolute top-1.5 left-1.5 flex size-5 items-center justify-center rounded-md text-muted-foreground outline-hidden ring-sidebar-ring hover:bg-sidebar-foreground/10 hover:text-sidebar-foreground focus-visible:ring-2"
          >
            <ChevronRightIcon className="size-4 transition-transform group-data-[state=open]/collapsible:rotate-90" />
          </button>
        </CollapsibleTrigger>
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
                    {listStateLabel(session.state) === "needsYou" ? (
                      <span className="shrink-0 text-xs" data-state-label="needsYou">
                        {t("sessionList.states.needsYou")}
                      </span>
                    ) : (
                      <time
                        dateTime={new Date(session.lastActivityAtUnixMs).toISOString()}
                        className="shrink-0 text-xs text-muted-foreground tabular-nums"
                      >
                        {formatRelative(session.lastActivityAtUnixMs)}
                      </time>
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
