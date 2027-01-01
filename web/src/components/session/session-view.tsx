import { ArchiveIcon, ChevronDownIcon, MonitorIcon, MonitorOffIcon } from "lucide-react"
import { useQueryClient } from "@tanstack/react-query"
import { useEffect, useLayoutEffect, useMemo, useRef, useState } from "react"
import { useTranslation } from "react-i18next"
import { Link, useNavigate } from "react-router"

import { queryKeys } from "@/api/query-client"
import {
  invalidateAgentSessions,
  invalidateSessionRead,
  useAgentSessions,
  useDevices,
  useInterrupt,
  useModelProviders,
  useRecoverSession,
  useRenameSession,
  useSessionSettings,
  useResolveApproval,
  useRetryWorkspace,
  useSessionLedgerFollows,
  useArchivedSessionList,
  useSessionList,
  useSetSessionsArchived,
  useSetSessionsRead,
  useStopBackgroundTask,
} from "@/api/hooks"
import type { MessageAttachment, Project, SessionDetails, Speed, WorkspaceStatus } from "@/api/types"
import type { ApprovalRequest, QuestionAnswer, QuestionEvent } from "@/lib/types"
import { IssueProjectContext } from "@/components/issues/issue-context"
import { CodePreviewProvider } from "@/components/ai-elements/code-preview"
import { TabPanelLayout, TabPanelToggle } from "@/components/library/tab-panel"
import { AttentionMark } from "@/components/status-dot"
import { CodePathsProvider } from "@/components/files/code-paths"
import { SessionFiles } from "@/components/files/files-context"
import { TerminalSession } from "@/components/terminal/terminal-session"
import { PageHeader } from "@/components/page-header"
import { useAvailableModels } from "@/hooks/use-models"
import { useOverlayFocus } from "@/hooks/use-overlay-focus"
import { useSessionDelete } from "@/hooks/use-session-delete"
import { agentName } from "@/lib/agent-name"
import { lastInputWasKeyboard, lastInputWasTouch } from "@/lib/input-modality"
import { effortsFor, keptEffort, keptSpeed, loadSelection, modelName, runsOtherModel, saveSelection, speedsFor } from "@/lib/models"
import { shownSpeed, shownPermissionMode, type SessionSettingsChange } from "@/lib/session-settings"
import { agentRowState, agentToolOf } from "@/lib/agent-sessions"
import { currentQueueReason } from "@/lib/queue-reason"
import { listedTasks } from "@/lib/session-events/bgtasks"
import { withOutbox } from "@/lib/session-events/outbox"
import { firstSeqOf } from "@/lib/session-events/transcript"
import { circusOrToolCall } from "@/lib/session-events/codex"
import { unreadLineRow } from "@/lib/unread-line"
import { approvalNoLongerPending, sessionAttention } from "@/lib/session-state"
import { CONVERSATION_TAB, loadPanel } from "@/lib/tab-panel"
import { sessionTitle } from "@/lib/title"
import { newSessionPath, newSessionState } from "@/lib/tree"
import { interruptedTurnMessage, latestInterruptId } from "@/lib/turns"
import { sessionDraftKey } from "@/state/composer-drafts"
import { useOutbox, useOutboxMessages } from "@/state/outbox-context"
import { currentWorkerDisconnectedAt } from "@/lib/worker-link"
import { currentCacheStatus } from "@/lib/prompt-cache"
import { currentWorkspace, workspaceBlocks, workspaceEventText } from "@/lib/workspace"
import { cn } from "@/lib/utils"
import { stopBgTask, useBgTaskStops } from "@/state/bgtask-stops"
import { useModelSelectionOf } from "@/state/model-selections"
import { useSessionWatch } from "@/state/use-session-watch"

import type { SharedComposerHandle } from "./composer-context"
import { SharedComposer } from "./composer-shared"
import { ComposerTargetProvider } from "./composer-target"
import { FloatingComposer } from "./floating-composer"
import { TextPathLinks } from "./text-path-links"
import { liveTaskPreview } from "./bgtask-preview"
import { BgTaskContext, type BgTaskView } from "./bgtask-context"
import { AgentLinksContext, type AgentLinks } from "./agent-context"
import { AgentDialog } from "./agent-dialog"
import { AgentIndicator } from "./agent-indicator"
import { SessionNameChip } from "./agent-session"
import { BgTaskIndicator } from "./bgtask-indicator"
import { ConnectionBanner } from "./connection-banner"
import { ContextRing } from "./context-ring"
import type { DeleteSessionTarget } from "./delete-session-dialog"
import { actionErrorMessage, QuestionResolveError } from "./session-actions"
import { SessionConversation, type ConversationRowActions } from "./session-conversation"
import { SessionMenu } from "./session-menu"
import { ScrollToUnreadLine } from "./unread-line"
import { useConversation } from "./use-conversation"
import { useReadMarking, type UnreadLine as UnreadLineFrom } from "./use-read-marking"

import { RenameSessionDialog } from "@/components/rename-dialog"
import { BrokenCard, GoneNotice, ReadOnlyNotice, WorkerDisconnectedNotice } from "./session-notices"
import { SessionPrompt } from "./session-prompt"
import { ModelPanel, ModelsLoadFailed } from "./model-panel"
import { PermissionModePicker } from "./permission-mode"
import { LedgerButton, SessionLedgerSheet } from "./session-ledger"
import { WorkspaceNotice } from "./workspace-notice"

export function SessionView({
  project,
  session,
  fresh,
}: {
  project: Project
  session: SessionDetails
  /** `session` is a read made since the page opened (see `useReadMarking`). */
  fresh: boolean
}) {
  const { t } = useTranslation()
  const navigate = useNavigate()
  const { sessionId } = session
  const watch = useSessionWatch(sessionId)
  const { transcript, connection } = watch
  const outbox = useOutbox()
  const outboxMessages = useOutboxMessages(sessionId)
  const all = useMemo(() => withOutbox(transcript.events, outboxMessages), [transcript.events, outboxMessages])
  // The Ledger's button is for a session that changed the Ledger: merged or discarded changes are lines of its conversation.
  const ledgerChangedBefore = useMemo(() => transcript.events.some((e) => e.kind === "ledger"), [transcript.events])
  const conversation = useConversation(session, transcript, all)
  const { events, busy, rows } = conversation
  // Messages the stream shows now leave the outbox (also once a send that
  // the stream answered first has finished).
  useEffect(() => {
    if (outboxMessages.length === 0) return
    const shown = new Set<string>()
    for (const e of transcript.events) if (e.kind === "user_message" && e.clientMsgId) shown.add(e.clientMsgId)
    outbox.forget(sessionId, shown)
  }, [outbox, sessionId, transcript.events, outboxMessages])
  // What can change the agents shows in the main session's view first: an
  // agent tool's result, and an agent_stopped note.
  const agentEvents = useMemo(
    () =>
      transcript.events.filter(
        (e) =>
          (e.kind === "note" && e.noteKind === "agent_stopped") ||
          (() => {
            const call = circusOrToolCall(e)
            return call !== null && agentToolOf(call.tool) !== null && (call.output !== undefined || call.error !== undefined)
          })(),
      ).length,
    [transcript.events],
  )
  // Poll from the first agent tool call or notification.
  const usesAgents = useMemo(
    () =>
      transcript.events.some(
        (e) => {
          if (e.kind === "note") return e.noteKind === "agent_stopped"
          const call = circusOrToolCall(e)
          return call !== null && agentToolOf(call.tool) !== null
        },
      ),
    [transcript.events],
  )
  // A main session's agents, for the header's list, the links in its notes
  // and tool cards, and its delete dialog; polled once it has any or uses
  // its agent tools.
  const agentList = useAgentSessions(sessionId, { live: usesAgents })
  const agents = useMemo(() => agentList.data ?? [], [agentList.data])
  // The project's main sessions, archived ones too, to link the ones its
  // notes and tool cards name (the list the sidebar polls anyway), once the
  // view shows a message from or to another main session, or a call that
  // names one.
  const usesPeers = useMemo(
    () =>
      transcript.events.some((e) => {
        if (e.kind === "note") return e.noteKind === "peer_message"
        const call = circusOrToolCall(e)
        if (call === null) return false
        const tool = agentToolOf(call.tool)
        return tool === "team" || tool === "session_send" || tool === "session_read"
      }),
    [transcript.events],
  )
  const sessionList = useSessionList(undefined, { enabled: usesPeers }).data
  const archivedList = useArchivedSessionList(project.projectId, { enabled: usesPeers }).data
  const agentLinks = useMemo<AgentLinks>(
    () => ({
      projectId: project.projectId,
      mainSessionId: sessionId,
      agents: new Set(agents.map((a) => a.name)),
      // Names are unique in a project; a session archived since the lists were read is in either.
      mainByName: new Map(
        [...(archivedList ?? []), ...(sessionList ?? [])]
          .filter((s) => s.projectId === project.projectId && s.parentSessionId === "" && s.name !== "")
          .map((s) => [s.name, s.sessionId]),
      ),
    }),
    [project.projectId, sessionId, agents, sessionList, archivedList],
  )
  const seenAgentEvents = useRef(agentEvents)
  const queryClientForAgents = useQueryClient()
  useEffect(() => {
    if (agentEvents === seenAgentEvents.current) return
    seenAgentEvents.current = agentEvents
    invalidateAgentSessions(queryClientForAgents, sessionId)
  }, [agentEvents, queryClientForAgents, sessionId])

  const interrupt = useInterrupt()
  const removeSession = useSessionDelete(project.projectId)
  const recover = useRecoverSession()
  const rename = useRenameSession()
  const setArchived = useSetSessionsArchived()
  const setRead = useSetSessionsRead()
  const resolveApproval = useResolveApproval()
  const retryWorkspace = useRetryWorkspace()
  // While the session holds a lease, only what its worker offers with its provider: its CLI switches in place.
  const available = useAvailableModels(session.device, {
    agent: session.agent,
    lease: session.leaseProviderId ? { providerId: session.leaseProviderId, workerId: session.leaseWorkerId } : undefined,
    local: session.local,
  })
  const models = available.models
  // A refusal can change which rows the panel offers. Hold its displayed
  // selection until it closes, while sends keep following the session.
  const [panelChoice, setPanelChoice] = useState<Pick<SessionDetails, "model" | "effort"> | null>(null)
  const queryClient = useQueryClient()
  // The lease isn't announced live: read the session, the workers and the
  // providers again for its worker's models.
  const openModels = (open: boolean) => {
    if (open) {
      invalidateSessionRead(queryClient, sessionId)
      available.refresh()
    }
    setPanelChoice(open ? { model: selection.model, effort } : null)
  }
  // The composer's model and effort, here only, sent with each message; a speed picked for another model, with the next.
  const [selection, select] = useModelSelectionOf(session)
  const [ledgerOpen, setLedgerOpen] = useState(false)
  // The drawer opens from the header's button, not a SheetTrigger: focus goes back to it.
  const {
    triggerRef: ledgerButton,
    onOpenChange: ledgerFocusChange,
    onCloseAutoFocus: ledgerCloseFocus,
  } = useOverlayFocus<HTMLButtonElement>()
  const openLedger = (open: boolean) => {
    ledgerFocusChange(open)
    setLedgerOpen(open)
  }
  // The last action that failed, shown until the next one.
  const [actionError, setActionError] = useState<unknown>(null)
  // Each call settles on its own promise: a mutation's per-call callbacks
  // fire only for its latest call, so a failure followed by another call
  // (deciding another approval meanwhile) would go unseen.
  const act = <Req,>(mutation: { mutateAsync: (req: Req) => Promise<unknown> }, req: Req) => {
    setActionError(null)
    mutation.mutateAsync(req).catch(setActionError)
  }

  // A main session's permission mode and speed change at once
  // (UpdateSession). While a change is on its way its control shows it;
  // then the session's own (`shownPermissionMode`, `shownSpeed`). A change
  // made here waits for the CLI's answer: a refusal (`setting_changed`)
  // shows on the action error line too, not only in the conversation.
  const settings = useSessionSettings(sessionId)
  // The session as cached now: a change's answer is cached before the
  // control lets go of the change, but the query tells this view a moment
  // later, which would show the old value in between.
  const current = queryClient.getQueryData<SessionDetails>(queryKeys.session(sessionId)) ?? session
  const [sending, setSending] = useState<{ permissionMode?: string; speed?: Speed }>({})
  const changeSetting = (change: SessionSettingsChange) => {
    setActionError(null)
    const setting = "speed" in change ? "speed" : "permission_mode"
    const chosen = "speed" in change ? change.speed : change.permissionMode
    setSending((s) => ({ ...s, ...change }))
    // A later change of the same control replaces this one.
    const sent = () =>
      setSending((s) => {
        const key = setting === "speed" ? "speed" : "permissionMode"
        if (s[key] !== chosen) return s
        const rest = { ...s }
        delete rest[key]
        return rest
      })
    settings.mutateAsync(change).then(
      sent,
      (error: unknown) => {
        sent()
        setActionError(error)
      },
    )
  }
  const menuTrigger = useRef<HTMLDivElement>(null)
  // The rename dialog, from the menu; a failure shows in it.
  const [renaming, setRenaming] = useState(false)

  const ledger = session.ledger
  useSessionLedgerFollows(sessionId, ledger?.updatedAtUnixMs ?? 0)

  const devices = useDevices()
  // The composer state the page's composer and the full view's floating one share.
  const sharedComposer = useRef<SharedComposerHandle>(null)
  const conversationRef = useRef<HTMLDivElement>(null)
  // After an action that hands the turn back to the user: the composer on
  // screen (the floating one's, from its card), a ring only when the action
  // came from the keyboard, and not at all after a touch, where focusing a
  // text field would pop up the on-screen keyboard.
  const focusComposer = () => {
    if (lastInputWasTouch()) return
    sharedComposer.current?.field()?.focus({ preventScroll: true, focusVisible: lastInputWasKeyboard() } as FocusOptions)
  }

  // What the composer shows and sends: an effort the model doesn't take is
  // its start effort, and a model without efforts sends none; a speed it
  // doesn't offer is standard. The session's speed changes at once
  // (`changeSetting`); one picked while another model is selected goes
  // with the next message, which switches to that model.
  const selectedModel = models?.find((m) => m.modelId === selection.model)
  const effort = keptEffort(selection.effort, session.agent, selectedModel)
  const speed = keptSpeed(selection.speed ?? sending.speed ?? shownSpeed(current), session.agent, selectedModel)
  const choice = {
    model: selection.model,
    ...(effortsFor(session.agent, selectedModel).length > 0 ? { effort } : {}),
    ...(selection.speed !== undefined ? { speed } : {}),
  }

  const send = (text: string, attachments: readonly MessageAttachment[]) => {
    setActionError(null)
    // New sessions start with the model last sent. Its effort and speed
    // are choices for them only when picked here, or when they are the
    // stored choices already; else a new session starts at its model's
    // start effort and at standard speed.
    if (choice.model !== "") {
      const stored = loadSelection()
      const effortStays = choice.effort !== undefined && ((selection.effortChosen === true && choice.effort === selection.effort) || stored.effort === choice.effort)
      const speedStays = speed !== "standard" && (selection.speedChosen === speed || stored.speed === speed)
      saveSelection({
        agent: session.agent,
        model: choice.model,
        ...(effortStays ? { effort: choice.effort } : {}),
        ...(speedStays ? { speed } : {}),
      })
    }
    // The message shows in the conversation, failed or not; nothing to do here. Choices
    // it carries leave the composer once the server takes them (the outbox's `onSent`).
    outbox.send(sessionId, text, { choice, attachments }).catch(() => {})
  }

  // A speed picked for the session's own model changes the session's at
  // once; one for another model waits for the message that switches to it.
  const changeSpeed = (next: Speed) => {
    if (selection.model === session.model) {
      select({ speed: undefined, speedChosen: next })
      changeSetting({ speed: next })
    } else select({ speed: next, speedChosen: next })
  }

  // Approvals that can't be decided any more: the session is read-only, or
  // the server no longer counts the request (`approvalNoLongerPending`).
  const lapsed = (approval: ApprovalRequest) => approvalNoLongerPending(approval, session)

  // The session stays read while the page shows it; the unread line marks
  // where the page found it read up to, and stays with its message.
  // The conversation is on screen: not under another tab of the full view
  // (the page's, or the floating composer's card). Read marking waits while
  // it isn't. At first as the panel kept for the session says, before the
  // panel tells.
  const [conversationShown, setConversationShown] = useState(() => conversationShownAtFirst(sessionId))
  const reading = useReadMarking({ session, fresh, lastSeq: transcript.lastSeq, shown: conversationShown })
  const [pin, setPin] = useState<{ line: UnreadLineFrom; seq: number } | null>(null)
  const pinned = pin && pin.line === reading.line ? pin.seq : null
  const unreadAt = reading.line
    ? unreadLineRow(
        rows,
        { first: (id) => firstSeqOf(transcript, id), request: (id) => transcript.requests.get(id) },
        reading.line,
        pinned,
      )
    : null
  // Pinned to its message's seq once found.
  if (reading.line && unreadAt && pinned === null) {
    setPin({ line: reading.line, seq: unreadAt.seq })
  }
  // Marked unread from its own page, the session would be read again at
  // once: marking stops, and the page leaves for the project's new session page.
  const markUnread = () => {
    setActionError(null)
    // A mark read in flight lands first, or the server could take it after.
    reading
      .pause()
      .then(() => setRead.mutateAsync({ sessionIds: [sessionId], read: false }))
      .then(() => void navigate(newSessionPath(project.projectId)))
      .catch((error: unknown) => {
        reading.resume()
        setActionError(error)
      })
  }
  // The folder isn't ready: no turn runs, messages wait. The latest of
  // GetSession and the stream says how far it is.
  const workspace = currentWorkspace(session.workspace, transcript.workspace)
  // Its history is full: it runs nothing again (the stream may say so before the read).
  const readOnly = session.serverState === "read_only" || watch.readOnly
  const waitsForFolder = workspaceBlocks(workspace) && !readOnly && !watch.gone
  // A CLI that compacts before its turn starts has the session already.
  const waiting = !busy && session.state === "queued" && !waitsForFolder && !transcript.activity
  const queueReason = currentQueueReason(
    { reason: session.queueReason, resetsAtUnixMs: session.queueResetsAtUnixMs },
    session.readSentAtMs,
    transcript.queue,
  )
  const announcement = useWorkspaceAnnouncement(workspace, waitsForFolder)
  // What the full view's pinned tab and its composer's corner button mark.
  const attention = useMemo(
    () => sessionAttention(events, { busy, queued: waiting, unread: session.unread }),
    [events, busy, waiting, session.unread],
  )

  const device = devices.data?.find((d) => d.name === session.device)
  const deviceOffline = device?.online === false
  // What keeps the session's device from opening a terminal or reading its files now.
  const deviceBlocker =
    session.archivedAtUnixMs > 0 ? "archived" : workspaceBlocks(workspace) ? "folder" : deviceOffline ? "offline" : null
  // The worker holding the lease lost its connection; it has 40 to 60
  // seconds to come back before the lease (and a running turn) ends.
  const workerDisconnectedAt = currentWorkerDisconnectedAt(
    session.workerDisconnectedAtUnixMs,
    session.readSentAtMs,
    transcript.worker,
  )
  // Anything that needs the server waits for the connection, once its loss
  // is noticed: the brief reconnect when the server ends a stream (about
  // once an hour) doesn't block anything, and calls don't need the stream.
  const disconnected =
    connection.kind !== "connected" && watch.lossNoticed ? t("session.connection.disconnected") : null
  const interruptId = session.state === "interrupted" ? latestInterruptId(events) : undefined
  // The CLI may run another model than it was last switched to (a
  // fallback, say): the model button keeps the selection and marks it (see
  // `runsOtherModel`).
  const providerData = useModelProviders().data
  const providerList = providerData ?? []
  // A lease with a provider deleted since: none of its models are known.
  const leaseProviderGone =
    session.leaseProviderId !== "" &&
    providerData !== undefined &&
    !providerData.some((p) => p.providerId === session.leaseProviderId)
  const context = transcript.context
  // The keepalive switch and the cache: the stream's when newer than the read.
  const cacheStatus = currentCacheStatus(
    { keepalive: session.keepalive, cache: session.cache },
    session.readSentAtMs,
    transcript.cache,
  )
  const runningOther =
    context && runsOtherModel(context)
      ? t("session.context.runningOther", {
          actual: modelName(context.model, providerList).name,
          selected: modelName(context.selectedModel, providerList).name,
        })
      : undefined

  // Going read-only ends what waits in the same step; a card that still shows
  // as waiting for a moment can't be pressed, for the reason the notice gives.
  const approvalBlocked = (approval: ApprovalRequest) => {
    if (readOnly) return t("session.readOnly.notice")
    if (lapsed(approval)) return t("session.approval.noLongerPending")
    return disconnected
  }
  // Questions whose answers or dismissal are on their way: their cards stay
  // disabled until the stream says how they ended, or the call fails.
  const [resolving, setResolving] = useState<ReadonlySet<string>>(() => new Set())
  const resolveQuestion = (approvalId: string, answers: QuestionAnswer[] | null) => {
    setActionError(null)
    setResolving((ids) => new Set(ids).add(approvalId))
    resolveApproval
      .mutateAsync({ sessionId, approvalId, approve: answers !== null, ...(answers ? { answers } : {}) })
      .catch((error: unknown) => {
        setActionError(new QuestionResolveError(error))
        setResolving((ids) => new Set([...ids].filter((id) => id !== approvalId)))
      })
  }
  // Questions don't expire.
  const questionBlocked = (question: QuestionEvent) => {
    if (readOnly) return t("session.readOnly.notice")
    if (question.approvalId && resolving.has(question.approvalId)) return t("session.question.sending")
    return disconnected
  }

  const rowActions: ConversationRowActions = {
    actionsDisabledReason: disconnected,
    approvalDisabledReason: approvalBlocked,
    questionDisabledReason: questionBlocked,
    interruptedActions: (eventId) =>
      eventId === interruptId
        ? {
            onRetry: () => {
              const message = interruptedTurnMessage(events)
              if (message !== null) send(message.text, message.attachments)
              focusComposer()
            },
            onContinue: () => {
              send(t("session.continuePrompt"), [])
              focusComposer()
            },
            disabledReason: disconnected,
          }
        : undefined,
    // A model the session's provider refused goes as the one chosen since.
    onRetrySend: (clientMsgId) => void outbox.retry(clientMsgId, choice).catch(() => {}),
    onDecide: (approvalId, approve) => act(resolveApproval, { sessionId, approvalId, approve }),
    onResolveQuestion: resolveQuestion,
  }

  // Background tasks: the header's list, Stop, and the preview of their output.
  const stopTask = useStopBackgroundTask()
  const listed = useMemo(() => listedTasks(transcript.bgtasks), [transcript.bgtasks])
  // Kept per session, so a stop under way outlives a visit elsewhere.
  const stops = useBgTaskStops(sessionId)
  // The tasks as they are now, for a stop that fails after they changed.
  const latestTasks = useRef(transcript.bgtasks)
  useLayoutEffect(() => {
    latestTasks.current = transcript.bgtasks
  })
  const stopBackgroundTask = (taskId: string) => {
    setActionError(null)
    stopBgTask(sessionId, taskId, {
      stop: () => stopTask.mutateAsync({ sessionId, taskId }),
      output: transcript.bgtasks.byId.get(taskId)?.output ?? null,
      stillRunning: () => latestTasks.current.byId.get(taskId)?.status === "running",
      onError: setActionError,
    })
  }
  const bgTaskView: BgTaskView = {
    tasks: transcript.bgtasks,
    stopping: stops.stopping,
    notRunning: stops.notRunning,
    stopDisabledReason: disconnected,
    onStop: stopBackgroundTask,
  }

  // What deleting it is about: a session that runs (a turn or a background
  // task) is interrupted first, which its dialog says. One that only waits
  // to run (queued) isn't running.
  const deleteTarget: DeleteSessionTarget = {
    sessionId,
    remove: removeSession,
    ledger,
    // Its agents go with it, and running ones are interrupted too.
    running:
      busy ||
      session.serverState === "running" ||
      listed.some((task) => task.status === "running") ||
      agents.some((a) => agentRowState(a) === "running"),
    agents: agentList.data?.length,
  }
  // A new session in the same project, on the same device and in the same
  // location: the project's new session page, with that location chosen.
  const newSessionHere = () =>
    void navigate(newSessionPath(project.projectId), {
      state: newSessionState({ device: session.device, path: session.workspace ? "" : session.cwd }),
    })

  // Why the composer can't be typed in, in its own words; null when it can.
  const composerBlocked = watch.gone
    ? t("session.gone")
    : readOnly
      ? t("session.readOnly.notice")
      : session.state === "broken"
        ? t("session.broken.composerDisabled")
        : null
  const queue = waiting
    ? { state: queueReason, onChooseModel: disconnected === null ? () => openModels(true) : undefined }
    : null
  // A message just sent that wasn't kept says so before the session's own flag arrives.
  const viewFull = session.viewTruncated || outboxMessages.some((m) => m.delivery === "not_kept")
  // In the conversation, at its end: the line recording the outcome takes its place.
  const workspaceNotice = waitsForFolder && (
    <WorkspaceNotice
      workspace={workspace}
      retryDisabledReason={disconnected}
      retrying={retryWorkspace.isPending}
      onRetry={() => {
        setActionError(null)
        retryWorkspace.mutate({ sessionId }, { onError: setActionError, onSuccess: focusComposer })
      }}
    />
  )

  // The last action that failed, over the composer on screen (the page's, or the floating one's).
  const actionErrorLine = actionError !== null && (
    <p role="alert" className="px-1 text-sm text-destructive select-text">
      {actionErrorMessage(actionError)}
    </p>
  )

  // At most one notice above the composer: gone > read-only (instead of
  // it) > broken > worker disconnected. A device offline is only marked in
  // the header.
  let notice = null
  if (session.state === "broken" && !watch.gone) {
    notice = (
      <BrokenCard
        agent={session.agent}
        disabledReason={disconnected}
        deleteTarget={deleteTarget}
        onContinueWithout={() => act(recover, { sessionId })}
        onContinued={focusComposer}
      />
    )
  } else if (!readOnly && !watch.gone && workerDisconnectedAt > 0) {
    notice = (
      <WorkerDisconnectedNotice />
    )
  }

  return (
    <>
    {/* "#12" in the messages is an issue of the session's project; plain
        text while the project's issues are off (reading them would fail). */}
    <IssueProjectContext.Provider value={project.ledgerAndIssues ? project.projectId : null}>
    <AgentLinksContext.Provider value={agentLinks}>
    <BgTaskContext.Provider value={bgTaskView}>
      {/* Around the header too: its list of background tasks opens their output. */}
      <CodePreviewProvider live={(preview) => liveTaskPreview(preview, transcript.bgtasks, t)}>
        {/* Attachments and Library references in the messages and the composer open in tabs beside the conversation. */}
        {/* A main session's terminals are tabs of the panel. */}
        <TerminalSession sessionId={sessionId} blocker={deviceBlocker}>
        {/* And its working directory on the device, as the Files tab. */}
        <SessionFiles sessionId={sessionId} title={session.title} device={session.device} cwd={session.cwd} blocker={deviceBlocker} busy={busy}>
        {/* Its composer, where the Files tab puts a path; why it can't be typed in, in its own words. */}
        <ComposerTargetProvider reason={composerBlocked}>
        {/* One composer state for the page's composer and the full view's floating one: one text, one draft. */}
        <SharedComposer ref={sharedComposer} draftKey={sessionDraftKey(sessionId)} attachTo={sessionId} insertable={composerBlocked === null}>
        <TabPanelLayout
          sessionId={sessionId}
          onConversationShown={setConversationShown}
          // The full view's pinned tab: the session's title, and what it wants of the user.
          conversation={{ title: sessionTitle(session.title), mark: <AttentionMark attention={attention} /> }}
          // Over the full view's other tabs, for a session that can take a message.
          floating={
            composerBlocked === null && session.archivedAtUnixMs === 0 ? (
              <FloatingComposer
                agent={session.agent}
                title={sessionTitle(session.title)}
                attention={attention}
                busy={busy}
                sendDisabledReason={disconnected}
                attachDisabledReason={disconnected}
                onSend={send}
                onStop={() => act(interrupt, { sessionId })}
                // The last action's failure, as above the page's composer.
                error={actionErrorLine}
                conversation={
                  <SessionConversation
                    session={session}
                    transcript={transcript}
                    conversation={conversation}
                    projectId={project.projectId}
                    actions={rowActions}
                    queue={queue}
                    viewFull={viewFull}
                    className="pt-4 pb-6"
                  >
                    {workspaceNotice}
                  </SessionConversation>
                }
              />
            ) : undefined
          }
        >
        <div className="relative flex h-full min-h-0 flex-col">
          <PageHeader
            floating
            actions={
              <>
                <BgTaskIndicator tasks={listed} />
                <AgentIndicator agents={agents} />
                {/* The session's repository state will sit beside its Ledger. */}
                <LedgerButton ref={ledgerButton} status={ledger} changedBefore={ledgerChangedBefore} onOpen={() => openLedger(true)} />
                <DeviceMark device={session.device} offline={deviceOffline} className="hidden @4xl:inline-flex" />
                {/* In a narrow header, the folder's badge and banner already say it. */}
                {deviceOffline && !waitsForFolder && (
                  <span className="flex shrink-0 @4xl:hidden">
                    <OfflineMark device={session.device} />
                  </span>
                )}
                {/* Last, at the row's end, where the panel's own button stands while it shows. */}
                <TabPanelToggle />
              </>
            }
          >
            <Link
              to={newSessionPath(project.projectId)}
              className="hidden shrink-0 rounded-sm text-muted-foreground outline-none hover:text-foreground focus-visible:ring-2 focus-visible:ring-ring/50 @2xl:inline"
            >
              {project.name}
            </Link>
            <span className="hidden text-muted-foreground @2xl:inline" aria-hidden>
              /
            </span>
            {/* The title is the session's menu, as its trigger covers it. */}
            <div
              ref={menuTrigger}
              className={cn(
                "relative -ml-1.5 flex min-w-0 items-center gap-1 rounded-md px-1.5 py-1",
                !watch.gone && "hover:bg-accent has-data-[state=open]:bg-accent",
              )}
            >
              <h1 className="min-w-0 truncate font-medium">{sessionTitle(session.title)}</h1>
              {!watch.gone && (
                <>
                  <ChevronDownIcon className="size-3.5 shrink-0 text-muted-foreground" aria-hidden />
                  <SessionMenu
                    // Over the whole of the title: a press anywhere on it opens the menu.
                    trigger={
                      <button
                        type="button"
                        aria-label={t("session.actions")}
                        className="absolute inset-0 rounded-md outline-none focus-visible:ring-2 focus-visible:ring-ring/50"
                      />
                    }
                    target={deleteTarget}
                    archived={session.archivedAtUnixMs > 0}
                    onRename={() => setRenaming(true)}
                    onArchive={(archive: boolean) => act(setArchived, { sessionIds: [sessionId], archived: archive })}
                    archiveHint={agents.length > 0 ? t("session.agents.archiveHint") : undefined}
                    // An archived session shows no unread anywhere, so it can't be marked.
                    onMarkUnread={session.archivedAtUnixMs > 0 ? undefined : markUnread}
                  />
                </>
              )}
            </div>
            {session.name && <SessionNameChip name={session.name} />}
            {session.archivedAtUnixMs > 0 && <ArchivedMark />}
          </PageHeader>
          <RenameSessionDialog
            open={renaming}
            onOpenChange={setRenaming}
            current={session.title}
            save={(title) => rename.mutateAsync({ sessionId, title })}
            // Back to the session's menu.
            onCloseAutoFocus={(event) => {
              event.preventDefault()
              menuTrigger.current?.querySelector("button")?.focus({ preventScroll: true })
            }}
          />

          {ledger && (
            <SessionLedgerSheet
              open={ledgerOpen}
              onOpenChange={openLedger}
              onCloseAutoFocus={ledgerCloseFocus}
              sessionId={sessionId}
              projectId={project.projectId}
              turnRunning={busy}
              deviceOffline={deviceOffline}
            />
          )}
          <ConnectionBanner connection={connection} noticed={watch.lossNoticed} />
          <span aria-live="polite" className="sr-only" data-workspace-announcement>
            {announcement}
          </span>

          {/* Paths written in it open in a file's tab on ⌘/Ctrl+click. */}
          <TextPathLinks target={conversationRef} />
          {/* A path written as inline code in a message opens on a plain click. */}
          <CodePathsProvider>
            <div ref={conversationRef} className="contents" data-conversation>
              <SessionConversation
                session={session}
                transcript={transcript}
                conversation={conversation}
                projectId={project.projectId}
                actions={rowActions}
                unreadIndex={unreadAt?.index ?? null}
                queue={queue}
                viewFull={viewFull}
                className="pt-18 pb-16"
              >
                <ScrollToUnreadLine opening={reading.line?.opened ? reading.line.readSeq : null} />
                {workspaceNotice}
              </SessionConversation>
            </div>
          </CodePathsProvider>

          <div className="mx-auto flex w-full max-w-3xl shrink-0 flex-col gap-2 px-4 pb-4">
            {actionErrorLine}
            {notice}
            {watch.gone ? (
              <GoneNotice />
            ) : readOnly ? (
              <ReadOnlyNotice onNewSession={newSessionHere} />
            ) : (
              <SessionPrompt
                placeholder={t("session.promptPlaceholder", { agent: agentName(session.agent) })}
                busy={busy}
                sendDisabledReason={disconnected}
                // An upload needs the server too.
                attachDisabledReason={disconnected}
                disabledReason={session.state === "broken" ? t("session.broken.composerDisabled") : null}
                onSend={send}
                onStop={() => act(interrupt, { sessionId })}
                tools={
                  available.failed ? (
                    <ModelsLoadFailed onRetry={available.retry} />
                  ) : (
                    models !== undefined && (
                      <ModelPanel
                        agent={session.agent}
                        model={panelChoice?.model ?? selection.model}
                        effort={panelChoice?.effort ?? effort}
                        speed={speed}
                        models={models}
                        inSession
                        // As sending: open during a turn too.
                        disabledReason={disconnected}
                        providerGone={leaseProviderGone}
                        reason={available.reason}
                        leased={session.leaseProviderId !== ""}
                        open={panelChoice !== null}
                        onOpenChange={openModels}
                        onModelChange={(model) => {
                          // An effort the new model doesn't take gives way to its start effort, no longer a
                          // choice; a speed waiting for the next message that it doesn't offer, to the session's.
                          const offered = models.find((m) => m.modelId === model)
                          const nextEffort = keptEffort(panelChoice?.effort ?? effort, session.agent, offered)
                          setPanelChoice({ model, effort: nextEffort })
                          const speedWaits = selection.speed !== undefined && speedsFor(session.agent, offered).includes(selection.speed)
                          select({
                            model,
                            // Only an unsent effort edit can override the session's effort.
                            effort: selection.effortChosen && nextEffort === selection.effort ? nextEffort : undefined,
                            speed: speedWaits ? selection.speed : undefined,
                          })
                        }}
                        onEffortChange={(next) => {
                          setPanelChoice({ model: panelChoice?.model ?? selection.model, effort: next })
                          select({ effort: next })
                        }}
                        onSpeedChange={changeSpeed}
                        runningOther={runningOther}
                      />
                    )
                  )
                }
                context={
                  context && (
                    <ContextRing
                      sessionId={sessionId}
                      model={session.model}
                      context={context}
                      runningOther={runningOther}
                      leaseProviderId={session.leaseProviderId}
                      cache={cacheStatus}
                      archived={session.archivedAtUnixMs > 0}
                      // Keepalive is for Claude Code's prompt cache only.
                      keepalive={session.agent !== "codex"}
                    />
                  )
                }
                actions={
                  <PermissionModePicker
                    agent={session.agent}
                    value={sending.permissionMode ?? shownPermissionMode(current)}
                    disabled={disconnected !== null}
                    // Claude Code takes a new mode at its next permission check, Codex from its next turn.
                    timing={session.agent === "codex" ? "next_turn" : "immediate"}
                    onChange={(permissionMode) => changeSetting({ permissionMode })}
                  />
                }
              />
            )}
          </div>
        </div>
        </TabPanelLayout>
        </SharedComposer>
        </ComposerTargetProvider>
        </SessionFiles>
        </TerminalSession>
      </CodePreviewProvider>
    </BgTaskContext.Provider>
    </AgentLinksContext.Provider>
    </IssueProjectContext.Provider>
    {/* Outside the page's providers: the dialog has no tab panel, terminals or files. */}
    <AgentDialog
      project={project}
      mainSession={session}
      agents={agentList.data}
      agentsCurrent={agentList.isFetchedAfterMount && !agentList.isFetching && agentList.status === "success"}
      refetchAgents={() => void agentList.refetch()}
      links={agentLinks}
    />
    </>
  )
}

/**
 * What a live region says about the folder: each state while the session
 * waits for it (without the ticking time), and that it is ready once it
 * became ready while the page was open. Empty on the first render, so the
 * state the page opens with is announced too.
 */
function useWorkspaceAnnouncement(workspace: WorkspaceStatus | undefined, waits: boolean): string {
  const [mounted, setMounted] = useState(false)
  const [waited, setWaited] = useState(false)
  useEffect(() => {
    const timer = window.setTimeout(() => setMounted(true), 0)
    return () => window.clearTimeout(timer)
  }, [])
  if (waits && !waited) setWaited(true)
  if (!mounted || !workspace) return ""
  if (waits || (waited && workspace.state === "ready")) return workspaceEventText(workspace)
  return ""
}

/**
 * Whether the session's conversation is on screen as its page opens, by
 * the panel this browser keeps: not when the full view (never on a phone)
 * shows another tab than the conversation.
 */
function conversationShownAtFirst(sessionId: string): boolean {
  const kept = loadPanel(sessionId)
  const phone = typeof window !== "undefined" && window.innerWidth < 768
  return !kept.fullView || phone || kept.selected === CONVERSATION_TAB
}

/** Beside an archived session's title. */
function ArchivedMark() {
  const { t } = useTranslation()
  return (
    <span
      title={t("session.archivedMark")}
      data-archived-mark
      className="inline-flex h-6 shrink-0 items-center gap-1.5 border px-1.5 text-xs whitespace-nowrap text-muted-foreground sm:px-2"
    >
      <ArchiveIcon className="size-3.5" aria-hidden />
      <span className="max-sm:sr-only">{t("session.archivedMark")}</span>
    </span>
  )
}

/** The session's device in a box, and "offline" in it while the device is offline. */
function DeviceMark({ device, offline, className }: { device: string; offline: boolean; className?: string }) {
  const { t } = useTranslation()
  const Icon = offline ? MonitorOffIcon : MonitorIcon
  return (
    <span
      className={cn(
        "min-w-0 shrink-0 items-center gap-1 border px-1.5 text-xs leading-5 text-muted-foreground",
        className,
      )}
      title={offline ? t("session.deviceOfflineMark", { device }) : t("session.onDevice", { device })}
    >
      <Icon className="size-3 shrink-0" aria-hidden />
      <span className="max-w-40 truncate">{device}</span>
      {offline && <span>{t("common.offline")}</span>}
    </span>
  )
}

/** "offline" next to the session's device; names the device for assistive technology. */
function OfflineMark({ device }: { device: string }) {
  const { t } = useTranslation()
  return (
    <span
      className="inline-flex items-center gap-1 border px-1 text-xs leading-4 text-muted-foreground"
      title={t("session.deviceOfflineMark", { device })}
    >
      <MonitorOffIcon className="size-3" aria-hidden />
      <span aria-hidden>{t("common.offline")}</span>
      <span className="sr-only">{t("session.deviceOfflineMark", { device })}</span>
    </span>
  )
}
