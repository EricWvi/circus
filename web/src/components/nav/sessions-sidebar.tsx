import { useRef, useState, type ComponentProps, type ReactNode } from "react"
import { Slot } from "radix-ui"
import { Link, useNavigate } from "react-router"
import {
  ChevronRightIcon,
  CircleDotIcon,
  EllipsisIcon,
  LightbulbIcon,
  ListChecksIcon,
  PlusIcon,
  ScrollTextIcon,
  Settings2Icon,
  SquarePenIcon,
} from "lucide-react"
import { useTranslation } from "react-i18next"

import { errorMessage } from "@/api/errors"
import {
  ArchiveStopped,
  useProjects,
  useRenameSession,
  useSessionList,
  useSetSessionsArchived,
  useSetSessionsRead,
} from "@/api/hooks"
import { useOpenIssueCount } from "@/api/issue-hooks"
import type { Project, SessionSummary } from "@/api/types"
import { useShowNotice } from "@/components/notice-context"
import { useOpenNewProject } from "@/components/projects/new-project-context"
import { RenameSessionDialog } from "@/components/rename-dialog"
import { SessionMenu } from "@/components/session/session-menu"
import { StatusDot, UnreadDot, WorkspaceMark } from "@/components/status-dot"
import { Collapsible, CollapsibleContent, CollapsibleTrigger } from "@/components/ui/collapsible"
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuShortcut,
  DropdownMenuTrigger,
} from "@/components/ui/dropdown-menu"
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
import { runsNow } from "@/hooks/use-bulk-delete"
import { useMenuFocus } from "@/hooks/use-menu-focus"
import { useSessionDelete } from "@/hooks/use-session-delete"
import { i18n } from "@/i18n/i18n"
import { lastInputWasKeyboard } from "@/lib/input-modality"
import { listStateLabel } from "@/lib/session-state"
import { sessionTitle } from "@/lib/title"
import {
  buildTree,
  issuesPath,
  ledgerPath,
  memoryPath,
  newSessionPath,
  projectSessionsPath,
  projectSettingsPath,
  sessionPath,
  type ProjectNode,
} from "@/lib/tree"
import { cn } from "@/lib/utils"

import { SidebarTop } from "./sidebar-top"
import { rowStates } from "./styles"

/** The most sessions a project shows in the sidebar; its sessions page lists them all. */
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
  newSessionOpen = false,
}: {
  activeSessionId?: string
  /** The project whose own page (new session, sessions, settings, ledger, issues or memory) is open. */
  activeProjectId?: string
  /** Whether that page is the project's new session page. */
  newSessionOpen?: boolean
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
                newSessionOpen={node.project.projectId === activeProjectId && newSessionOpen}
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
  newSessionOpen,
}: {
  node: ProjectNode
  activeSessionId?: string
  active: boolean
  newSessionOpen: boolean
}) {
  const { t } = useTranslation()
  const [open, setOpen] = useState(true)
  const { isMobile, setOpenMobile } = useSidebar()
  // Collapsed, its name says when one of its sessions is unread.
  const unread = sessions.some((s) => s.unread)

  // The row folds the project open or shut; the icons at its end open the
  // project's menu (its sessions, Ledger, issues, memory and settings) and
  // its new session page.
  return (
    <Collapsible asChild open={open} onOpenChange={setOpen} className="group/collapsible">
      <SidebarMenuItem>
        <CollapsibleTrigger asChild>
          {/* Room for the two icons at the end; the menu button's own padding makes room for one. */}
          <SidebarMenuButton isActive={active} className={cn("pr-14 group-has-data-[sidebar=menu-action]/menu-item:pr-14", rowStates)}>
            <ChevronRightIcon className="text-muted-foreground transition-transform group-data-[state=open]/collapsible:rotate-90" />
            <span className={cn("flex-1 truncate", !open && unread && "font-semibold")} data-project-unread={(!open && unread) || undefined}>
              {project.name}
            </span>
          </SidebarMenuButton>
        </CollapsibleTrigger>
        {/*
          The project's actions, quietly: shown while the row is hovered or
          focused or its menu is open (always on touch screens). Not kept shown
          while one of its pages is open: the row itself marks that.
        */}
        <div
          className={cn(
            "absolute top-1.5 right-1.5 flex items-center gap-1 group-data-[collapsible=icon]:hidden",
            "md:opacity-0 md:peer-hover/menu-button:opacity-100 md:peer-focus-visible/menu-button:opacity-100 md:focus-within:opacity-100 md:hover:opacity-100 md:has-data-[state=open]:opacity-100 [@media(hover:none)]:opacity-100",
          )}
        >
          <ProjectMenu project={project} sessions={sessions} />
          <ProjectAction asChild title={t("projects.newSession")}>
            <Link
              to={newSessionPath(project.projectId)}
              aria-label={t("sidebar.newSessionIn", { name: project.name })}
              aria-current={newSessionOpen ? "page" : undefined}
              onClick={() => isMobile && setOpenMobile(false)}
            >
              <SquarePenIcon />
            </Link>
          </ProjectAction>
        </div>
        <CollapsibleContent>
          <SidebarMenuSub className="mr-0 pr-0">
            {sessions.length === 0 && (
              <li className="px-2 py-1 text-xs text-muted-foreground">{t("sidebar.noActiveSessions")}</li>
            )}
            {shownSessions(sessions, activeSessionId).map((session) => (
              <SidebarMenuSubItem key={session.sessionId} className="group/session relative">
                <SidebarMenuSubButton
                  asChild
                  isActive={session.sessionId === activeSessionId}
                  // Room for the row's menu button only while it shows.
                  className={`h-8 ${rowStates} ${SESSION_MENU_ROOM}`}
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
                <SessionRowMenu session={session} project={project} open={session.sessionId === activeSessionId} />
              </SidebarMenuSubItem>
            ))}
            {sessions.length > SIDEBAR_SESSIONS && (
              <SidebarMenuSubItem>
                <SidebarMenuSubButton asChild className={`h-8 text-muted-foreground ${rowStates}`}>
                  <Link to={projectSessionsPath(project.projectId)} onClick={() => isMobile && setOpenMobile(false)}>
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

/**
 * The project's menu, from the ellipsis at the end of its row: its sessions
 * page, its Ledger and issues (while it keeps them), its memory and its
 * settings. Beside its sessions, how many of them want the user (unread,
 * or waiting on an approval or an answer); beside its issues, how many are
 * open, read while the menu is open. Neither is shown at zero.
 */
function ProjectMenu({ project, sessions }: { project: Project; sessions: SessionSummary[] }) {
  const { t } = useTranslation()
  const { isMobile, setOpenMobile } = useSidebar()
  const menuFocus = useMenuFocus()
  const [open, setOpen] = useState(false)
  const id = project.projectId
  const wanting = sessions.filter((s) => s.unread || listStateLabel(s.state) === "needsYou").length
  const openIssues = useOpenIssueCount(id, { enabled: open && project.ledgerAndIssues }).data
  const items: { to: string; icon: ReactNode; label: string; count?: string }[] = [
    {
      to: projectSessionsPath(id),
      icon: <ListChecksIcon />,
      label: t("sidebar.projectMenu.manageSessions"),
      count: wanting > 0 ? String(wanting) : undefined,
    },
    ...(project.ledgerAndIssues
      ? [
          { to: ledgerPath(id), icon: <ScrollTextIcon />, label: t("sidebar.projectMenu.ledger") },
          {
            to: issuesPath(id),
            icon: <CircleDotIcon />,
            label: t("sidebar.projectMenu.issues"),
            count: openIssues && openIssues.count > 0 ? `${openIssues.count}${openIssues.more ? "+" : ""}` : undefined,
          },
        ]
      : []),
    { to: memoryPath(id), icon: <LightbulbIcon />, label: t("sidebar.projectMenu.memory") },
    { to: projectSettingsPath(id), icon: <Settings2Icon />, label: t("sidebar.projectMenu.settings") },
  ]
  return (
    <DropdownMenu open={open} onOpenChange={setOpen}>
      <DropdownMenuTrigger asChild {...menuFocus.trigger}>
        <ProjectAction
          aria-label={t("sidebar.projectActions", { name: project.name })}
          title={t("sidebar.projectActions", { name: project.name })}
        >
          <EllipsisIcon />
        </ProjectAction>
      </DropdownMenuTrigger>
      <DropdownMenuContent align="start" className="w-auto min-w-44" {...menuFocus.content}>
        {items.map((item) => (
          <DropdownMenuItem key={item.to} asChild>
            <Link to={item.to} onClick={() => isMobile && setOpenMobile(false)}>
              {item.icon}
              {item.label}
              {item.count && <DropdownMenuShortcut className="tracking-normal tabular-nums">{item.count}</DropdownMenuShortcut>}
            </Link>
          </DropdownMenuItem>
        ))}
      </DropdownMenuContent>
    </DropdownMenu>
  )
}

/** While a session's row is hovered, focused by keyboard or its menu is open (always on touch screens). */
const SESSION_MENU_ROOM =
  "group-hover/session:pr-7 group-has-focus-visible/session:pr-7 group-has-data-[state=open]/session:pr-7 [@media(hover:none)]:pr-7"
const SESSION_MENU_SHOWN =
  "md:opacity-0 md:group-hover/session:opacity-100 md:group-has-focus-visible/session:opacity-100 md:has-data-[state=open]:opacity-100 [@media(hover:none)]:opacity-100"

/**
 * A session's menu, from the ellipsis at the end of its row: the same as
 * its title's on its page. The button lies over the row's end and takes no
 * room while it isn't shown.
 */
function SessionRowMenu({ session, project, open }: { session: SessionSummary; project: Project; open: boolean }) {
  const { t } = useTranslation()
  const navigate = useNavigate()
  const showNotice = useShowNotice()
  const rename = useRenameSession()
  const setArchived = useSetSessionsArchived()
  const setRead = useSetSessionsRead()
  const remove = useSessionDelete(project.projectId)
  const [renaming, setRenaming] = useState(false)
  const trigger = useRef<HTMLDivElement>(null)
  const { sessionId } = session
  const title = sessionTitle(session.title)
  const failed = (titleKey: "sessionList.archiveFailed" | "sessionList.markReadFailed" | "sessionList.markUnreadFailed") => (error: unknown) =>
    showNotice({
      content: () => ({
        title: i18n.t(titleKey, { count: 1 }),
        lines: [{ text: errorMessage(error instanceof ArchiveStopped ? error.cause : error) }],
      }),
    })
  return (
    <div ref={trigger} className={cn("absolute top-1.5 right-1.5 flex", SESSION_MENU_SHOWN)}>
      <SessionMenu
        trigger={
          <ProjectAction
            aria-label={t("sidebar.sessionActions", { name: title })}
            title={t("sidebar.sessionActions", { name: title })}
          >
            <EllipsisIcon />
          </ProjectAction>
        }
        target={{ sessionId, ledger: session.ledger, running: runsNow(session), remove }}
        archived={false}
        onRename={() => setRenaming(true)}
        onArchive={() => void setArchived.mutateAsync({ sessionIds: [sessionId], archived: true }).catch(failed("sessionList.archiveFailed"))}
        unread={session.unread}
        onMarkUnread={() => {
          const read = session.unread
          // Its open page would read it again at once: leave the page first, as its own menu does.
          if (!read && open) void navigate(newSessionPath(project.projectId))
          void setRead
            .mutateAsync({ sessionIds: [sessionId], read })
            .catch(failed(read ? "sessionList.markReadFailed" : "sessionList.markUnreadFailed"))
        }}
      />
      <RenameSessionDialog
        open={renaming}
        onOpenChange={setRenaming}
        current={session.title}
        save={(next) => rename.mutateAsync({ sessionId, title: next })}
        // The menu item that opened it is gone: focus goes back to the row's button, its ring only after the keyboard.
        onCloseAutoFocus={(event) => {
          event.preventDefault()
          trigger.current
            ?.querySelector("button")
            ?.focus({ preventScroll: true, focusVisible: lastInputWasKeyboard() } as FocusOptions)
        }}
      />
    </div>
  )
}

/**
 * A small button at the end of a project's row, styled as a sidebar row
 * action; `asChild` makes its child (a link) the button. Neither icon is
 * marked while its page is open: the row is.
 */
function ProjectAction({
  asChild = false,
  className,
  ...props
}: ComponentProps<"button"> & { asChild?: boolean }) {
  const Comp = asChild ? Slot.Root : "button"
  return (
    <Comp
      type={asChild ? undefined : "button"}
      data-sidebar="menu-action"
      className={cn(
        "relative flex aspect-square w-5 items-center justify-center rounded-md p-0 text-muted-foreground/60 ring-sidebar-ring outline-hidden after:absolute after:-inset-1 hover:text-muted-foreground data-[state=open]:text-muted-foreground focus-visible:ring-2 md:after:hidden [&_svg]:size-4 [&_svg]:shrink-0",
        rowStates,
        className,
      )}
      {...props}
    />
  )
}
