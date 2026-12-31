import { useEffect, useLayoutEffect, useMemo, useRef, useState } from "react"
import { useTranslation } from "react-i18next"
import { useLocation, useNavigate } from "react-router"

import { isApiError } from "@/api/errors"
import { useInterrupt, useSession } from "@/api/hooks"
import type { Project, SessionDetails } from "@/api/types"
import { CodePreviewProvider } from "@/components/ai-elements/code-preview"
import { IssueProjectContext } from "@/components/issues/issue-context"
import { Dialog, DialogBody, DialogContent, DialogHeader, DialogTitle } from "@/components/ui/dialog"
import { useEffortName, useModelNames } from "@/hooks/use-models"
import { agentRowState, type AgentRowState } from "@/lib/agent-sessions"
import { currentQueueReason } from "@/lib/queue-reason"
import { sessionTitle } from "@/lib/title"
import { AGENT_PARAM, pushedAgentDialog } from "@/lib/tree"
import { currentCacheStatus, type CacheStatus } from "@/lib/prompt-cache"
import type { LiveContext } from "@/lib/session-events/sdk-notices"
import { currentWorkspace, workspaceBlocks } from "@/lib/workspace"
import { useAgentWatch } from "@/state/use-agent-watch"

import { AgentLinksContext, type AgentLinks } from "./agent-context"
import { AgentComposerNotice, AgentKindIcon, SessionNameChip } from "./agent-session"
import { ConnectionBanner } from "./connection-banner"
import { ContextRing } from "./context-ring"
import { actionErrorMessage } from "./session-actions"
import { SessionConversation, type ConversationRowActions } from "./session-conversation"
import { useConversation } from "./use-conversation"

/**
 * An agent's session, in a dialog over its main session's page: the agent
 * named by the page's `?agent=` among `agents`, the main session's agents
 * (undefined while they load: nothing shows until they have). A name that
 * isn't among them goes from the address only once `agentsCurrent` says
 * the list was read since the page opened (a list cached from an earlier
 * visit may predate the agent, and is read again once for it); until then,
 * and while the list fails to load, nothing shows and the parameter stays.
 * Closing goes back to the
 * entry before when opening pushed it from this page, else takes the
 * parameter away in place, so Back afterwards doesn't open it again.
 */
export function AgentDialog({
  project,
  mainSession,
  agents,
  agentsCurrent,
  refetchAgents,
  links,
}: {
  project: Project
  mainSession: SessionDetails
  agents: readonly SessionDetails[] | undefined
  /** `agents` was read since the page opened, and no read is under way or failed since. */
  agentsCurrent: boolean
  /** Reads `agents` again. */
  refetchAgents: () => void
  /** The main session's names, for the links in the agent's conversation. */
  links: AgentLinks
}) {
  const location = useLocation()
  const navigate = useNavigate()
  const name = new URLSearchParams(location.search).get(AGENT_PARAM)
  const agent = (name !== null && agents?.find((a) => a.name === name)) || null

  const close = () => {
    if (pushedAgentDialog(location.state)) void navigate(-1)
    else void navigate(withoutAgent(location), { replace: true, state: location.state })
  }
  // A name that isn't one of its agents goes, once a current list says so.
  const unknown = name !== null && agentsCurrent && agents !== undefined && agent === null
  useEffect(() => {
    if (unknown) void navigate(withoutAgent(location), { replace: true, state: location.state })
  }, [unknown, location, navigate])
  // Not in a list read before (another visit's): read it again, once per name.
  const askedFor = useRef<string | null>(null)
  useEffect(() => {
    if (name === null || agent !== null || agents === undefined || agentsCurrent || askedFor.current === name) return
    askedFor.current = name
    refetchAgents()
  }, [name, agent, agents, agentsCurrent, refetchAgents])

  // The agent last shown, while the dialog closes.
  const [last, setLast] = useState<SessionDetails | null>(null)
  if (agent !== null && agent !== last) setLast(agent)
  const shown = agent ?? last

  // Where focus goes back to: what had it when the dialog opened, or the
  // agents' button once that is gone (a row of the list, which closed) or
  // when nothing had it (opened from the address).
  const opener = useRef<HTMLElement | null>(null)
  const open = agent !== null
  useLayoutEffect(() => {
    if (open && document.activeElement instanceof HTMLElement) opener.current = document.activeElement
  }, [open])

  return (
    <Dialog open={open} onOpenChange={(next) => !next && close()}>
      {shown && (
        <DialogContent
          pane
          aria-describedby={undefined}
          // One size whatever it shows: the session page's column, as high as fits.
          className="sm:max-w-none md:h-[85dvh] md:w-[min(52rem,calc(100%-2rem))] md:max-w-none"
          data-agent-dialog={shown.name}
          // Focus starts on the dialog itself, never on a control a stray
          // Enter would press (the name chip copies the name); Tab reaches
          // the chip first.
          onOpenAutoFocus={(event) => {
            event.preventDefault()
            ;(event.currentTarget as HTMLElement).focus({ preventScroll: true })
          }}
          onCloseAutoFocus={(event) => {
            event.preventDefault()
            const had = opener.current
            const back =
              had && had !== document.body && had.isConnected
                ? had
                : document.querySelector<HTMLElement>("[data-agent-indicator]")
            back?.focus({ preventScroll: true })
          }}
        >
          <AgentView
            key={shown.sessionId}
            project={project}
            mainSession={mainSession}
            listed={shown}
            links={links}
            historyState={location.state}
          />
        </DialogContent>
      )}
    </Dialog>
  )
}

/** The page's address without the agent's dialog. */
function withoutAgent({ search, hash }: { search: string; hash: string }) {
  const rest = new URLSearchParams(search)
  rest.delete(AGENT_PARAM)
  const left = rest.toString()
  return { search: left ? `?${left}` : "", hash }
}

/**
 * The dialog's content for one agent (key it by session): its watch, live
 * while this is mounted (see `use-agent-watch`), its header, conversation
 * and the notice in the composer's place.
 */
function AgentView({
  project,
  mainSession,
  listed,
  links,
  historyState,
}: {
  project: Project
  mainSession: SessionDetails
  /** The agent as its main session's list has it, until its own read comes. */
  listed: SessionDetails
  links: AgentLinks
  /** The state of the dialog's history entry, which another agent's dialog shown in its place keeps. */
  historyState: unknown
}) {
  const { t } = useTranslation()
  const { sessionId } = listed
  const read = useSession(sessionId)
  const session = read.data ?? listed
  const watch = useAgentWatch(sessionId, mainSession.sessionId)
  const { transcript, connection } = watch
  const conversation = useConversation(session, transcript, transcript.events)
  const { busy } = conversation
  const gone = watch.gone || (isApiError(read.error, "not_found") && !read.data)
  const readOnly = session.serverState === "read_only" || watch.readOnly
  const disconnected =
    connection.kind !== "connected" && watch.lossNoticed ? t("session.connection.disconnected") : null
  const workspace = currentWorkspace(session.workspace, transcript.workspace)
  const waitsForFolder = workspaceBlocks(workspace) && !readOnly && !gone
  const waiting = !busy && session.state === "queued" && !waitsForFolder && !transcript.activity
  const queueReason = currentQueueReason(
    { reason: session.queueReason, resetsAtUnixMs: session.queueResetsAtUnixMs },
    session.readSentAtMs,
    transcript.queue,
  )
  const interrupt = useInterrupt()
  const [actionError, setActionError] = useState<unknown>(null)
  const stop = () => {
    setActionError(null)
    interrupt.mutateAsync({ sessionId }).catch(setActionError)
  }
  // Only its main session talks to it: nothing in its conversation sends or decides.
  const watchOnly = () => t("session.agentDialog.watchOnly")
  const rowActions: ConversationRowActions = {
    actionsDisabledReason: disconnected,
    approvalDisabledReason: watchOnly,
    questionDisabledReason: watchOnly,
    onRetrySend: () => {},
    onDecide: () => {},
    onResolveQuestion: () => {},
  }
  // In the agent's conversation, another agent's name shows that agent here.
  const dialogLinks = useMemo(() => ({ ...links, inDialog: { state: historyState } }), [links, historyState])
  const state = agentRowState(session)

  return (
    <>
      <AgentHeader
        session={session}
        state={state}
        context={transcript.context}
        cache={currentCacheStatus({ keepalive: session.keepalive, cache: session.cache }, session.readSentAtMs, transcript.cache)}
      />
      <DialogBody className="border-t">
        <ConnectionBanner connection={connection} noticed={watch.lossNoticed} />
        {gone ? (
          <p className="m-auto p-6 text-center text-sm text-muted-foreground select-text" data-agent-dialog-gone>
            {t("session.gone")}
          </p>
        ) : (
          <>
            <IssueProjectContext.Provider value={project.ledgerAndIssues ? project.projectId : null}>
              <AgentLinksContext.Provider value={dialogLinks}>
                {/* Its code blocks enlarge in a dialog over this one. */}
                <CodePreviewProvider>
                  <SessionConversation
                    session={session}
                    transcript={transcript}
                    conversation={conversation}
                    projectId={project.projectId}
                    actions={rowActions}
                    queue={waiting ? { state: queueReason } : null}
                    viewFull={session.viewTruncated}
                    className="pt-6 pb-8"
                  />
                </CodePreviewProvider>
              </AgentLinksContext.Provider>
            </IssueProjectContext.Provider>
            <div className="mx-auto flex w-full max-w-3xl shrink-0 flex-col gap-2 px-4 pb-4">
              {actionError !== null && (
                <p role="alert" className="px-1 text-sm text-destructive select-text">
                  {actionErrorMessage(actionError)}
                </p>
              )}
              <AgentComposerNotice
                mainName={mainSession.name}
                shutDown={
                  state === "shut_down" ||
                  transcript.events.some((e) => e.kind === "session_read_only" && e.reason === "shutdown")
                }
                threadLost={
                  session.agentInfo?.codexThreadLost === true ||
                  transcript.events.some((e) => e.kind === "session_read_only" && e.reason === "codex_thread_lost")
                }
                readOnly={readOnly}
                busy={busy}
                stopDisabledReason={disconnected}
                onStop={stop}
              />
            </div>
          </>
        )}
      </DialogBody>
    </>
  )
}

/**
 * The dialog's two rows: the CLI's icon, the agent's title, its name
 * (pressing it copies it) and its state in words, with the close button at
 * the end; under them, quietly, its context use, model and effort. Both
 * rows are there from the first frame, whatever has loaded.
 */
function AgentHeader({
  session,
  state,
  context,
  cache,
}: {
  session: SessionDetails
  state: AgentRowState
  context: LiveContext | null
  cache: CacheStatus
}) {
  const { t } = useTranslation()
  const nameOf = useModelNames()
  const effortName = useEffortName()
  const model = session.model ? nameOf(session.model).name : ""
  const effort = session.effort ? effortName(session.effort) : ""
  return (
    <DialogHeader>
      <div className="flex h-7 min-w-0 items-center gap-2" data-agent-dialog-title>
        <AgentKindIcon agent={session.agent} className="size-4" />
        <DialogTitle className="min-w-0 truncate leading-7">{sessionTitle(session.title)}</DialogTitle>
        {session.name && <SessionNameChip name={session.name} always />}
        <span className="shrink-0 text-xs whitespace-nowrap text-muted-foreground" data-agent-dialog-state={state}>
          {t(`session.agents.state.${state}`)}
        </span>
      </div>
      <div className="flex h-8 min-w-0 items-center gap-1.5 text-xs text-muted-foreground" data-agent-dialog-model>
        {/* The ring's room is kept before it comes, centered under the CLI's icon. */}
        <span className="-ml-2 flex size-8 shrink-0 items-center justify-center">
          {context && (
            <ContextRing
              sessionId={session.sessionId}
              model={session.model}
              context={context}
              leaseProviderId={session.leaseProviderId}
              cache={cache}
              archived={session.archivedAtUnixMs > 0}
              // An agent has no keepalive.
              keepalive={false}
            />
          )}
        </span>
        {model && <span className="min-w-0 truncate">{model}</span>}
        {effort && <span className="shrink-0 whitespace-nowrap">{model ? `· ${effort}` : effort}</span>}
      </div>
    </DialogHeader>
  )
}
