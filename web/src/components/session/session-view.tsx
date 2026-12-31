import { ArchiveIcon, ChevronDownIcon, FileWarningIcon, HourglassIcon, MonitorIcon, MonitorOffIcon } from "lucide-react"
import { useQueryClient } from "@tanstack/react-query"
import { useEffect, useLayoutEffect, useMemo, useRef, useState } from "react"
import { useTranslation } from "react-i18next"
import { Link, useNavigate } from "react-router"
import { useStickToBottomContext } from "use-stick-to-bottom"

import { errorMessage, isApiError } from "@/api/errors"
import { queryKeys } from "@/api/query-client"
import { i18n } from "@/i18n/i18n"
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
  useSession,
  useSessionLedgerFollows,
  useArchivedSessionList,
  useSessionList,
  useSetSessionsArchived,
  useSetSessionsRead,
  useStopBackgroundTask,
} from "@/api/hooks"
import type { AgentKind, MessageAttachment, Project, SessionDetails, Speed, WorkspaceStatus } from "@/api/types"
import type { ApprovalRequest, QuestionAnswer, QuestionEvent } from "@/lib/types"
import {
  Conversation,
  ConversationContent,
  ConversationScrollButton,
} from "@/components/ai-elements/conversation"
import { IssueProjectContext } from "@/components/issues/issue-context"
import { CodePreviewProvider } from "@/components/ai-elements/code-preview"
import { CodeScrollContext } from "@/components/ai-elements/code-preview-context"
import { TabPanelLayout, TabPanelToggle } from "@/components/library/tab-panel"
import { CodePathsProvider } from "@/components/files/code-paths"
import { SessionFiles } from "@/components/files/files-context"
import { TerminalSession } from "@/components/terminal/terminal-session"
import { Shimmer } from "@/components/ai-elements/shimmer"
import { DevOnly } from "@/components/dev-only"
import { PageHeader } from "@/components/page-header"
import { useAvailableModels, useModelNames } from "@/hooks/use-models"
import { useOverlayFocus } from "@/hooks/use-overlay-focus"
import { useSessionDelete } from "@/hooks/use-session-delete"
import { useSeconds } from "@/hooks/use-seconds"
import { useDeveloperMode } from "@/hooks/use-developer-mode"
import { agentName } from "@/lib/agent-name"
import { lastInputWasKeyboard, lastInputWasTouch } from "@/lib/input-modality"
import { effortsFor, keptEffort, keptSpeed, loadSelection, modelName, runsOtherModel, saveSelection, speedsFor } from "@/lib/models"
import { shownSpeed, shownPermissionMode, type SessionSettingsChange } from "@/lib/session-settings"
import { retryReason, type LiveActivity } from "@/lib/session-events/sdk-notices"
import { LIBRARY_SESSIONS_PATH } from "@/lib/library"
import { agentRowState, agentToolOf, isAgentSession } from "@/lib/agent-sessions"
import { currentQueueReason, queueReasonFix, queueReasonText, queueResetsTitle, type QueueState } from "@/lib/queue-reason"
import { listedTasks } from "@/lib/session-events/bgtasks"
import { withOutbox } from "@/lib/session-events/outbox"
import { groupOpen, itemOpen, previewOpened, setGroupOpen, setItemOpen } from "@/lib/session-events/tool-cards"
import { requestLines } from "@/lib/session-events/api-requests"
import { anchoredLines } from "@/lib/session-events/keepalives"
import { conversationRows } from "@/lib/session-events/tool-groups"
import { firstSeqOf } from "@/lib/session-events/transcript"
import { circusOrToolCall, codexCardOpens } from "@/lib/session-events/codex"
import { unreadLineRow } from "@/lib/unread-line"
import { serverNow } from "@/lib/server-clock"
import { approvalNoLongerPending, showsTurnFailure, turnRunning } from "@/lib/session-state"
import { sessionTitle } from "@/lib/title"
import { newSessionPath, newSessionState, sessionPath } from "@/lib/tree"
import { developerOnlyRow } from "@/lib/turn-errors"
import { interruptedTurnMessage, latestInterruptId } from "@/lib/turns"
import { sessionDraftKey } from "@/state/composer-drafts"
import { useOutbox, useOutboxMessages } from "@/state/outbox-context"
import { currentWorkerDisconnectedAt } from "@/lib/worker-link"
import { currentCacheStatus } from "@/lib/prompt-cache"
import { currentWorkspace, workspaceBlocks, workspaceEventText } from "@/lib/workspace"
import { cn } from "@/lib/utils"
import { stopBgTask, useBgTaskStops } from "@/state/bgtask-stops"
import { codeScrollMemory, useToolCards } from "@/state/tool-cards"
import { useModelSelectionOf } from "@/state/model-selections"
import { useSessionWatch } from "@/state/use-session-watch"

import { ComposerTargetProvider } from "./composer-target"
import { TextPathLinks } from "./text-path-links"
import { liveTaskPreview } from "./bgtask-preview"
import { BgTaskContext, type BgTaskView } from "./bgtask-context"
import { AgentLinksContext, type AgentLinks } from "./agent-context"
import { AgentIndicator } from "./agent-indicator"
import { AgentComposerNotice, AgentMark, SessionNameChip } from "./agent-session"
import { BgTaskIndicator } from "./bgtask-indicator"
import { ConnectionBanner } from "./connection-banner"
import { ContextRing } from "./context-ring"
import { CodexEventItem } from "./codex-event"
import { EventItem, TurnErrorRow } from "./event-list"
import { KeepPlaceOnRegroup } from "./keep-place"
import { AlwaysShowMessageActions, CONVERSATION_COLUMN } from "./message-actions"
import { CodexTurnUsageLine, KeepaliveAttemptLine, RequestUsageLine } from "./request-usage"
import type { DeleteSessionTarget } from "./delete-session-dialog"
import { SessionMenu } from "./session-menu"
import { CONVERSATION_GAP, ScrollToUnreadLine, UnreadLine } from "./unread-line"
import { useReadMarking, type UnreadLine as UnreadLineFrom } from "./use-read-marking"

import { RenameSessionDialog } from "@/components/rename-dialog"
import { BrokenCard, GoneNotice, ReadOnlyNotice, WorkerDisconnectedNotice } from "./session-notices"
import { SessionPrompt } from "./session-prompt"
import { ModelPanel, ModelsLoadFailed } from "./model-panel"
import { PermissionModePicker } from "./permission-mode"
import { ToolGroup } from "./tool-group"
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
  // An agent: read-only to the user, who watches it and can stop its turn.
  const agent = isAgentSession(session)
  // Only to name the main session: not polled.
  const mainSession = useSession(session.parentSessionId, { enabled: agent, poll: false }).data
  const outbox = useOutbox()
  const outboxMessages = useOutboxMessages(sessionId)
  const developerMode = useDeveloperMode()
  const events = useMemo(() => {
    const all = withOutbox(transcript.events, outboxMessages)
    // How the folder was made ready, and a turn's further failure lines, are details for developer mode.
    // Where a session became read-only shows no row: the notice in the composer's place says it.
    const rows = all.filter((e) => e.kind !== "session_read_only")
    return developerMode ? rows : rows.filter((e) => !developerOnlyRow(e))
  }, [transcript.events, outboxMessages, developerMode])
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
  const agentList = useAgentSessions(sessionId, { enabled: !agent, live: usesAgents })
  // Never read for an agent, which has no agents.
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
      byName: new Map(agents.map((a) => [a.name, a.sessionId])),
      // Names are unique in a project; a session archived since the lists were read is in either.
      mainByName: new Map(
        [...(archivedList ?? []), ...(sessionList ?? [])]
          .filter((s) => s.projectId === project.projectId && s.parentSessionId === "" && s.name !== "")
          .map((s) => [s.name, s.sessionId]),
      ),
    }),
    [project.projectId, agents, sessionList, archivedList],
  )
  const seenAgentEvents = useRef(agentEvents)
  const queryClientForAgents = useQueryClient()
  useEffect(() => {
    if (agent || agentEvents === seenAgentEvents.current) return
    seenAgentEvents.current = agentEvents
    invalidateAgentSessions(queryClientForAgents, sessionId)
  }, [agent, agentEvents, queryClientForAgents, sessionId])
  const [cards, updateCards] = useToolCards(sessionId)
  const codeScroll = useMemo(() => codeScrollMemory(sessionId), [sessionId])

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

  // Only a main session has a Ledger snapshot: an agent has no Ledger drawer or entry.
  const ledger = agent ? undefined : session.ledger
  useSessionLedgerFollows(sessionId, ledger?.updatedAtUnixMs ?? 0)

  const devices = useDevices()
  const composer = useRef<HTMLDivElement>(null)
  const conversation = useRef<HTMLDivElement>(null)
  // After an action that hands the turn back to the user: a ring only when
  // the action came from the keyboard, and not at all after a touch, where
  // focusing a text field would pop up the on-screen keyboard.
  const focusComposer = () => {
    if (lastInputWasTouch()) return
    composer.current
      ?.querySelector("textarea")
      ?.focus({ preventScroll: true, focusVisible: lastInputWasKeyboard() } as FocusOptions)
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

  const busy = turnRunning(transcript, session)
  // The running turn's tool calls one by one, open; those of turns that
  // ended in groups, closed (see tool-groups.ts and tool-cards.ts). A turn
  // whose end never reached the stream ends when the server says so.
  const openTurn = busy ? transcript.openTurnEvents : null
  const rows = useMemo(() => conversationRows(events, openTurn), [events, openTurn])
  // The session stays read while the page shows it; the unread line marks
  // where the page found it read up to, and stays with its message.
  // An agent is never unread: its page marks nothing.
  const reading = useReadMarking({ session, fresh, lastSeq: transcript.lastSeq, enabled: !agent })
  const [pin, setPin] = useState<{ line: UnreadLineFrom; seq: number } | null>(null)
  const pinned = pin && pin.line === reading.line ? pin.seq : null
  // An agent is never unread: no line.
  const unreadAt = reading.line && !agent
    ? unreadLineRow(
        rows,
        { first: (id) => firstSeqOf(transcript, id), request: (id) => transcript.requests.get(id) },
        reading.line,
        pinned,
      )
    : null
  // Pinned to its message's seq once found.
  if (reading.line && unreadAt && pinned === null && !agent) {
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
  // Developer mode: message times always, and each API request's cache use.
  const lines = useMemo(() => (developerMode ? requestLines(rows) : null), [developerMode, rows])
  // And each keepalive attempt, after the row it followed.
  const keepalives = useMemo(
    () => (developerMode ? anchoredLines(rows, transcript.keepalives) : null),
    [developerMode, rows, transcript.keepalives],
  )
  // And each Codex turn's usage (Codex reports it per turn, not per request).
  const codexTurns = useMemo(
    () => (developerMode ? anchoredLines(rows, transcript.codexTurns) : null),
    [developerMode, rows, transcript.codexTurns],
  )
  const keepaliveRows = (at: number) =>
    (keepalives?.get(at) ?? []).map((attempt) => (
      <DevOnly block key={`keepalive:${attempt.seq}`} className={cn("w-fit max-w-full", at >= 0 && "-mt-4")}>
        <KeepaliveAttemptLine attempt={attempt} />
      </DevOnly>
    ))
  const last = events.at(-1)
  const streamingText = last?.kind === "assistant_text" && last.streaming && last.text !== ""
  const lastIsTool =
    (last?.kind === "tool_call" && (last.status === "running" || last.status === "awaiting_approval")) ||
    (last?.kind === "question" && !last.async && (last.status === "asked" || last.status === "pending"))
  const showWorking = busy && !streamingText && !lastIsTool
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
    agents: agent ? 0 : agentList.data?.length,
  }
  // A new session in the same project, on the same device and in the same
  // location: the project's new session page, with that location chosen.
  const newSessionHere = () =>
    void navigate(newSessionPath(project.projectId), {
      state: newSessionState({ device: session.device, path: session.workspace ? "" : session.cwd }),
    })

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
    // "#12" in the messages is an issue of the session's project; plain
    // text while the project's issues are off (reading them would fail).
    <IssueProjectContext.Provider value={project.ledgerAndIssues ? project.projectId : null}>
    <AgentLinksContext.Provider value={agentLinks}>
    <BgTaskContext.Provider value={bgTaskView}>
      {/* Around the header too: its list of background tasks opens their output. */}
      <CodePreviewProvider live={(preview) => liveTaskPreview(preview, transcript.bgtasks, t)}>
        {/* Attachments and Library references in the messages and the composer open in tabs beside the conversation. */}
        {/* A main session's terminals are tabs of the panel. */}
        <TerminalSession sessionId={sessionId} enabled={!agent} blocker={deviceBlocker}>
        {/* And its working directory on the device, as the Files tab. */}
        <SessionFiles sessionId={sessionId} title={session.title} device={session.device} cwd={session.cwd} enabled={!agent} blocker={deviceBlocker} busy={busy}>
        {/* Its composer, where the Files tab puts a path; why it can't be typed in, in its own words. */}
        <ComposerTargetProvider
          reason={
            watch.gone
              ? t("session.gone")
              : readOnly
                ? t("session.readOnly.notice")
                : session.state === "broken"
                  ? t("session.broken.composerDisabled")
                  : null
          }
        >
        <TabPanelLayout sessionId={sessionId} agent={agent}>
        <div className="relative flex h-full min-h-0 flex-col">
          <PageHeader
            floating
            actions={
              <>
                <BgTaskIndicator tasks={listed} />
                <AgentIndicator agents={agents} />
                {/* The session's repository state will sit beside its Ledger. */}
                <LedgerButton ref={ledgerButton} status={ledger} onOpen={() => openLedger(true)} />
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
            {agent && (
              <>
                <Link
                  to={sessionPath({ sessionId: session.parentSessionId, projectId: project.projectId })}
                  className="hidden max-w-48 shrink truncate rounded-sm text-muted-foreground outline-none hover:text-foreground focus-visible:ring-2 focus-visible:ring-ring/50 @3xl:inline"
                  data-main-session-link
                >
                  {mainSession ? sessionTitle(mainSession.title) : session.parentSessionId}
                </Link>
                <span className="hidden text-muted-foreground @3xl:inline" aria-hidden>
                  /
                </span>
              </>
            )}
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
                    {...(agent
                      ? {}
                      : {
                          onArchive: (archive: boolean) => act(setArchived, { sessionIds: [sessionId], archived: archive }),
                          archiveHint: agents.length > 0 ? t("session.agents.archiveHint") : undefined,
                          // An archived session shows no unread anywhere, so it can't be marked.
                          onMarkUnread: session.archivedAtUnixMs > 0 ? undefined : markUnread,
                        })}
                  />
                </>
              )}
            </div>
            {session.name && <SessionNameChip name={session.name} />}
            {agent && <AgentMark codex={session.agent === "codex"} />}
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

          <CodeScrollContext.Provider value={codeScroll}>
            <AlwaysShowMessageActions value={developerMode}>
              {/* Paths written in it open in a file's tab on ⌘/Ctrl+click (a main session's page). */}
              {!agent && <TextPathLinks target={conversation} />}
              {/* A path written as inline code in a message opens on a plain click (a main session's page). */}
              <CodePathsProvider>
              <div ref={conversation} className="contents" data-conversation>
              <Conversation className="min-h-0">
                {/* content-size: the content size setting (index.css). The
                    side padding is in rem, the composer's px-4 at any content
                    size, so the column's edges line up with the composer's. */}
                <ConversationContent
                  className={cn(
                    CONVERSATION_COLUMN,
                    CONVERSATION_GAP,
                    "content-size mx-auto w-full max-w-3xl px-[1rem] pt-18 pb-16",
                  )}
                >
                  {events.length === 0 ? null : (
                    rows.flatMap((row, index) => {
                      // Each request's line right under the row it ends in,
                      // as rows of their own: the row's element stays as it is.
                      const after = [
                        ...(lines?.get(index) ?? []).map((line) => (
                          <DevOnly block key={`request:${line.id}`} className="-mt-4 w-fit max-w-full">
                            <RequestUsageLine line={line} />
                          </DevOnly>
                        )),
                        ...(codexTurns?.get(index) ?? []).map((turn) => (
                          <DevOnly block key={`codex-turn:${turn.seq}`} className="-mt-4 w-fit max-w-full">
                            <CodexTurnUsageLine turn={turn} model={session.model} />
                          </DevOnly>
                        )),
                        ...keepaliveRows(index),
                      ]
                      // The unread line before its message, as a row of its own too.
                      const before = [
                        ...(index === 0 ? keepaliveRows(-1) : []),
                        ...(unreadAt?.index === index ? [<UnreadLine key="unread-line" />] : []),
                      ]
                      if (row.kind === "tool_group") {
                        return [
                          ...before,
                          <ToolGroup
                            key={row.id}
                            id={row.id}
                            agent={session.agent}
                            items={row.items}
                            toolCalls={row.toolCalls}
                            open={groupOpen(cards, row)}
                            onOpenChange={(open) => updateCards((s) => setGroupOpen(s, row.id, open))}
                            itemOpen={(item) => itemOpen(cards, item, false)}
                            onItemOpenChange={(item, open) => updateCards((s) => setItemOpen(s, item.id, open, false))}
                          />,
                          ...after,
                        ]
                      }
                      const { event, live } = row
                      const card =
                        event.kind === "tool_call" || event.kind === "reasoning" || codexCardOpens(event)
                      // A Codex session's events go through the Codex renderer.
                      const Item = session.agent === "codex" ? CodexEventItem : EventItem
                      return [
                        ...before,
                        <Item
                          key={event.id}
                          event={event}
                          agent={session.agent}
                          open={card ? itemOpen(cards, event, live) : undefined}
                          onOpenChange={card ? (open) => updateCards((s) => setItemOpen(s, event.id, open, live)) : undefined}
                          onPreview={() => updateCards((s) => previewOpened(s, event.id, openTurn))}
                          projectId={project.projectId}
                          deviceName={session.device}
                          actionsDisabledReason={disconnected}
                          approvalDisabledReason={approvalBlocked}
                          questionDisabledReason={questionBlocked}
                          turnRunning={busy}
                          interruptedActions={
                            event.id === interruptId && !agent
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
                              : undefined
                          }
                          onRetrySend={(clientMsgId) => {
                            // A model the session's provider refused goes as the one chosen since.
                            outbox.retry(clientMsgId, choice).catch(() => {})
                          }}
                          onDecide={(approvalId, approve) => act(resolveApproval, { sessionId, approvalId, approve })}
                          onResolveQuestion={resolveQuestion}
                        />,
                        ...after,
                      ]
                    })
                  )}
                  <KeepPlaceOnRegroup turn={openTurn === null ? null : transcript.turnNo} />
                  <ScrollToUnreadLine opening={reading.line?.opened && !agent ? reading.line.readSeq : null} />
                  {showsTurnFailure(transcript, session, busy) && <TurnErrorRow scope="turn" message="" code="" agent={session.agent} />}
                  {/* A typed /compact compacts before its turn starts. */}
                  {transcript.activity ? (
                    <ActivityLine activity={transcript.activity} />
                  ) : (
                    showWorking && (
                      <div className="text-sm">
                        <Shimmer>{t("session.working")}</Shimmer>
                      </div>
                    )
                  )}
                  {/* In the conversation, at its end: the line recording the outcome takes its place. */}
                  {waitsForFolder && (
                    <WorkspaceNotice
                      workspace={workspace}
                      retryDisabledReason={disconnected}
                      retrying={retryWorkspace.isPending}
                      onRetry={() => {
                        setActionError(null)
                        retryWorkspace.mutate({ sessionId }, { onError: setActionError, onSuccess: focusComposer })
                      }}
                    />
                  )}
                  {waiting && (
                    <QueueNotice
                      queue={queueReason}
                      agent={session.agent}
                      model={session.model}
                      onChooseModel={disconnected === null ? () => openModels(true) : undefined}
                    />
                  )}
                  {/* A message just sent that wasn't kept says so before the session's own flag arrives. */}
                  {(session.viewTruncated || outboxMessages.some((m) => m.delivery === "not_kept")) && (
                    <p className="flex items-start gap-1.5 text-xs text-muted-foreground">
                      <FileWarningIcon className="mt-px size-3 shrink-0" aria-hidden />
                      {t("session.viewFull")}
                    </p>
                  )}
                </ConversationContent>
                <ConversationScrollButton aria-label={t("session.scrollToLatest")} />
                <KeepBottomOnShrink />
              </Conversation>
              </div>
              </CodePathsProvider>
            </AlwaysShowMessageActions>
          </CodeScrollContext.Provider>

          <div ref={composer} className="mx-auto flex w-full max-w-3xl shrink-0 flex-col gap-2 px-4 pb-4">
            {actionError !== null && (
              <p role="alert" className="px-1 text-sm text-destructive select-text">
                {actionErrorMessage(actionError)}
              </p>
            )}
            {notice}
            {watch.gone ? (
              <GoneNotice />
            ) : agent ? (
              <AgentComposerNotice
                mainName={mainSession?.name ?? ""}
                mainPath={sessionPath({ sessionId: session.parentSessionId, projectId: project.projectId })}
                shutDown={
                  agentRowState(session) === "shut_down" ||
                  transcript.events.some((e) => e.kind === "session_read_only" && e.reason === "shutdown")
                }
                threadLost={
                  session.agentInfo?.codexThreadLost === true ||
                  transcript.events.some((e) => e.kind === "session_read_only" && e.reason === "codex_thread_lost")
                }
                readOnly={readOnly}
                busy={busy}
                stopDisabledReason={disconnected}
                onStop={() => act(interrupt, { sessionId })}
              />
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
                draftKey={sessionDraftKey(sessionId)}
                attachTo={sessionId}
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
        </ComposerTargetProvider>
        </SessionFiles>
        </TerminalSession>
      </CodePreviewProvider>
    </BgTaskContext.Provider>
    </AgentLinksContext.Provider>
    </IssueProjectContext.Provider>
  )
}

/**
 * What the session does that only the CLI's live notices tell, in the
 * place of "Working…", with or without a turn running: compacting the
 * context, or retrying the API (why, and which attempt; the HTTP status on
 * hover).
 */
function ActivityLine({ activity }: { activity: LiveActivity }) {
  const { t } = useTranslation()
  if (activity.kind === "compacting") {
    return (
      <div className="text-sm" data-activity="compacting">
        <Shimmer>{t("session.activity.compacting")}</Shimmer>
      </div>
    )
  }
  const hover = [
    activity.errorStatus !== null && t("session.activity.httpStatus", { status: activity.errorStatus }),
    activity.error,
  ]
    .filter(Boolean)
    .join(" · ")
  return (
    <div className="text-sm" title={hover || undefined} data-activity="retry">
      <Shimmer>
        {t(`session.activity.retry.${retryReason(activity.error)}`, {
          attempt: activity.attempt,
          max: activity.maxRetries,
        })}
      </Shimmer>
    </div>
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

/** A failed answer or dismissal of a question, told apart from other actions. */
class QuestionResolveError extends Error {
  constructor(readonly error: unknown) {
    super("question resolve failed")
  }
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

/** Why a session action failed, by the server's answer. */
function actionErrorMessage(error: unknown): string {
  if (error instanceof QuestionResolveError) {
    // Dismissed elsewhere, superseded, or expired as the session became read-only: the stream will say which.
    if (isApiError(error.error, "failed_precondition")) return i18n.t("session.question.noLongerPending")
    return actionErrorMessage(error.error)
  }
  // Read-only, no longer broken, an approval already decided: the view is behind.
  if (isApiError(error, "failed_precondition")) return i18n.t("session.actionError.stale")
  if (isApiError(error, "not_found")) return i18n.t("session.actionError.gone")
  return errorMessage(error)
}

/**
 * When a banner or notice takes room from the conversation, a view that was
 * at the bottom stays there, so the latest messages don't slide out of sight.
 */
function KeepBottomOnShrink() {
  const { scrollRef } = useStickToBottomContext()
  useEffect(() => {
    const element = scrollRef.current
    if (!element) return
    let height = element.clientHeight
    const observer = new ResizeObserver(() => {
      const before = height
      height = element.clientHeight
      const wasAtBottom = element.scrollHeight - element.scrollTop - before <= 8
      if (height < before && wasAtBottom) element.scrollTop = element.scrollHeight
    })
    // The border box: the conversation pads the end of the view's content
    // box while it holds a clicked card in place.
    observer.observe(element, { box: "border-box" })
    return () => observer.disconnect()
  }, [scrollRef])
  return null
}

/**
 * Why the session waits for a worker, and what to do about it: the
 * providers on the Devices page for a provider's limit, secrets or used-up
 * quota (with when the earliest window resets, counting down, its time on
 * hover), the workers there for a missing agent or provider, another model
 * for one no provider offers.
 */
function QueueNotice({
  queue,
  agent,
  model,
  onChooseModel,
}: {
  queue: QueueState
  /** The session's agent kind: a missing agent or provider names its product. */
  agent: AgentKind
  model: string
  onChooseModel?: () => void
}) {
  const { t } = useTranslation()
  const nameOf = useModelNames()
  const { reason } = queue
  const now = useSeconds(reason === "quota_exhausted", serverNow, 30_000)
  if (reason === "unspecified") return <p className="text-sm text-muted-foreground">{t("session.queued")}</p>
  const action = "rounded-sm text-foreground underline underline-offset-4 outline-none hover:text-primary focus-visible:ring-2 focus-visible:ring-ring/50"
  const fix = queueReasonFix(reason)
  const name = nameOf(model)
  const text = queueReasonText(reason, agent, name.name, queue.resetsAtUnixMs, now)
  const choose = reason === "model_unavailable" && onChooseModel !== undefined
  return (
    <p role="status" data-queue-reason={reason} className="flex items-start gap-2 text-sm text-muted-foreground">
      <HourglassIcon className="mt-[3px] size-3.5 shrink-0" aria-hidden />
      <span className="min-w-0" title={reason === "model_unavailable" ? name.modelId : queueResetsTitle(queue)}>
        {text}
        {/* No space after Chinese punctuation, nor without an action after it. */}
        {(fix !== null || choose) && !/[。！？]$/.test(text) ? " " : ""}
        {fix === "providers" && (
          <Link to="/devices#providers" className={action}>
            {t("session.queue.openProviders")}
          </Link>
        )}
        {fix === "devices" && (
          <Link to="/devices" className={action}>
            {t("session.queue.openDevices")}
          </Link>
        )}
        {fix === "library" && (
          <Link to={LIBRARY_SESSIONS_PATH} className={action}>
            {t("session.queue.openLibrary")}
          </Link>
        )}
        {choose && (
          <button type="button" className={action} onClick={onChooseModel}>
            {t("session.queue.chooseModel")}
          </button>
        )}
      </span>
    </p>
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
