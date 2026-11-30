import { FileWarningIcon, HourglassIcon, MessageSquareDashedIcon, MonitorIcon, MonitorOffIcon } from "lucide-react"
import { useEffect, useLayoutEffect, useMemo, useReducer, useRef, useState } from "react"
import { useTranslation } from "react-i18next"
import { Link } from "react-router"
import { useStickToBottomContext } from "use-stick-to-bottom"

import { errorMessage, isApiError } from "@/api/errors"
import { i18n } from "@/i18n/i18n"
import {
  useChangeSessionProvider,
  useDevices,
  useInterrupt,
  useModelProviders,
  useRecoverSession,
  useResolveApproval,
  useRetryWorkspace,
  useSessionLedgerFollows,
  useStopBackgroundTask,
  useStopSession,
} from "@/api/hooks"
import type { ModelProvider, Project, QueueReason, SessionDetails, WorkspaceStatus } from "@/api/types"
import type { ApprovalRequest, QuestionAnswer, QuestionEvent, SessionEvent, SessionState } from "@/lib/types"
import {
  Conversation,
  ConversationContent,
  ConversationEmptyState,
  ConversationScrollButton,
} from "@/components/ai-elements/conversation"
import { CodePreviewProvider } from "@/components/ai-elements/code-preview"
import { CodeScrollContext } from "@/components/ai-elements/code-preview-context"
import { Shimmer } from "@/components/ai-elements/shimmer"
import { SessionProviderPicker } from "@/components/model-providers/provider-picker"
import { PageHeader } from "@/components/page-header"
import { useOverlayFocus } from "@/hooks/use-overlay-focus"
import { StatusBadge, WorkspaceBadge } from "@/components/status-dot"
import { lastInputWasKeyboard, lastInputWasTouch } from "@/lib/input-modality"
import { currentQueueReason, fixedOnProvidersSection, queueReasonText } from "@/lib/queue-reason"
import { runningTasks } from "@/lib/session-events/bgtasks"
import { withOutbox } from "@/lib/session-events/outbox"
import { cardShown, groupOpen, itemOpen, previewOpened, setGroupOpen, setItemOpen } from "@/lib/session-events/tool-cards"
import { conversationRows, placeOf } from "@/lib/session-events/tool-groups"
import { approvalLapsed, showsTurnFailure, turnRunning } from "@/lib/session-state"
import { sessionTitle } from "@/lib/title"
import { projectPath } from "@/lib/tree"
import { interruptedTurnInput, latestInterruptId } from "@/lib/turns"
import { useOutbox, useOutboxMessages } from "@/state/outbox-context"
import { currentWorkerDisconnectedAt } from "@/lib/worker-link"
import { currentWorkspace, workspaceBlocks, workspaceEventText } from "@/lib/workspace"
import { cn } from "@/lib/utils"
import { stopBgTask, useBgTaskStops } from "@/state/bgtask-stops"
import { codeScrollMemory, useToolCards } from "@/state/tool-cards"
import { useSessionWatch } from "@/state/use-session-watch"

import { BgTaskContext, type BgTaskView } from "./bgtask-context"
import { BgTaskIndicator } from "./bgtask-indicator"
import { ConnectionBanner } from "./connection-banner"
import { EventItem, TurnErrorRow } from "./event-list"
import { KeepPlaceOnRegroup } from "./keep-place"
import { SessionMenu } from "./session-menu"
import { BrokenCard, GoneNotice, StoppedNotice, WorkerDisconnectedNotice } from "./session-notices"
import { SessionPrompt } from "./session-prompt"
import { SessionPermissionMode } from "./permission-mode"
import { toolCallTrigger, toolCardElement } from "./tool-anchors"
import { ToolGroup } from "./tool-group"
import { LedgerButton, SessionLedgerSheet } from "./session-ledger"
import { WorkspaceBanner, WorkspaceComposerNote } from "./workspace-banner"

export function SessionView({ project, session }: { project: Project; session: SessionDetails }) {
  const { t } = useTranslation()
  const { sessionId } = session
  const watch = useSessionWatch(sessionId)
  const { transcript, connection } = watch
  const outbox = useOutbox()
  const outboxMessages = useOutboxMessages(sessionId)
  const events = useMemo(() => withOutbox(transcript.events, outboxMessages), [transcript.events, outboxMessages])
  // Messages the stream shows now leave the outbox (also once a send that
  // the stream answered first has finished).
  useEffect(() => {
    if (outboxMessages.length === 0) return
    const shown = new Set<string>()
    for (const e of transcript.events) if (e.kind === "user_message" && e.clientMsgId) shown.add(e.clientMsgId)
    outbox.forget(sessionId, shown)
  }, [outbox, sessionId, transcript.events, outboxMessages])
  const [cards, updateCards] = useToolCards(sessionId)
  const codeScroll = useMemo(() => codeScrollMemory(sessionId), [sessionId])

  const interrupt = useInterrupt()
  const stopSession = useStopSession()
  const recover = useRecoverSession()
  const resolveApproval = useResolveApproval()
  const retryWorkspace = useRetryWorkspace()
  const providers = useModelProviders()
  const changeProvider = useChangeSessionProvider()
  const [providerOpen, setProviderOpen] = useState(false)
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

  useSessionLedgerFollows(sessionId, session.ledger?.updatedAtUnixMs ?? 0)

  const devices = useDevices()
  const composer = useRef<HTMLDivElement>(null)
  // After an action that hands the turn back to the user: a ring only when
  // the action came from the keyboard, and not at all after a touch, where
  // focusing a text field would pop up the on-screen keyboard.
  const focusComposer = () => {
    if (lastInputWasTouch()) return
    composer.current
      ?.querySelector("textarea")
      ?.focus({ preventScroll: true, focusVisible: lastInputWasKeyboard() } as FocusOptions)
  }

  const send = (text: string) => {
    setActionError(null)
    // The message shows in the conversation, failed or not; nothing to do here.
    outbox.send(sessionId, text).catch(() => {})
  }

  // Approvals that can't be decided any more: the session stopped, or the
  // request lapsed (`approvalLapsed`; the server records no event for that).
  const pendingApprovals = events.some((e) => e.kind === "tool_call" && e.status === "awaiting_approval")
  const now = useNow(pendingApprovals ? 15_000 : null)
  const lapsed = (approval: ApprovalRequest) => approvalLapsed(approval, session, now)

  const busy = turnRunning(transcript, session)
  // The running turn's tool calls one by one, open; those of turns that
  // ended in groups, closed (see tool-groups.ts and tool-cards.ts). A turn
  // whose end never reached the stream ends when the server says so.
  const openTurn = busy ? transcript.openTurnEvents : null
  // Approvals that outlast their turn stay where they are as their own
  // cards; for a turn the server ended without its end reaching the
  // stream, any approval of it.
  const unrecordedTurn = busy ? null : transcript.openTurnEvents
  const standalone = useMemo(() => {
    if (!unrecordedTurn) return transcript.approvalsAfterTurn
    const ids = new Set(transcript.approvalsAfterTurn)
    for (const e of transcript.events) if (e.kind === "tool_call" && e.approval && unrecordedTurn.has(e.id)) ids.add(e.id)
    return ids
  }, [unrecordedTurn, transcript.approvalsAfterTurn, transcript.events])
  const rows = useMemo(() => conversationRows(events, openTurn, standalone), [events, openTurn, standalone])
  // A pending approval or question is what the user has to act on, whatever runs.
  const state =
    busy && session.state !== "awaiting_approval" ? "running" : waitingFor(session.state, events, lapsed)
  const last = events.at(-1)
  const streamingText = last?.kind === "assistant_text" && last.streaming && last.text !== ""
  const lastIsTool =
    (last?.kind === "tool_call" && (last.status === "running" || last.status === "awaiting_approval")) ||
    (last?.kind === "question" && (last.status === "asked" || last.status === "pending"))
  const showWorking = busy && !streamingText && !lastIsTool
  // The folder isn't ready: no turn runs, messages wait. The latest of
  // GetSession and the stream says how far it is.
  const workspace = currentWorkspace(session.workspace, transcript.workspace)
  const waitsForFolder = workspaceBlocks(workspace) && session.state !== "stopped" && !watch.gone
  const waiting = !busy && session.state === "queued" && !waitsForFolder
  const queueReason = currentQueueReason(session.queueReason, session.readSentAtMs, transcript.queue)
  const provider = providers.data?.find((p) => p.providerId === session.providerId)
  const announcement = useWorkspaceAnnouncement(workspace, waitsForFolder)

  const device = devices.data?.find((d) => d.name === session.device)
  const deviceOffline = device?.online === false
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
  const stopped = session.state === "stopped"
  // The provider changes only between turns; it takes effect when the next CLI starts.
  const providerBlocked =
    busy || session.serverState === "running" ? t("session.provider.blockedRunning") : disconnected
  // A change that became disallowed while the menu was open closes it.
  if (providerOpen && (providerBlocked !== null || stopped || watch.gone)) setProviderOpen(false)

  const approvalBlocked = (approval: ApprovalRequest) => {
    if (stopped) return t("session.approval.sessionStopped")
    if (lapsed(approval)) return t("session.approval.expired")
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
    if (stopped) return t("session.approval.sessionStopped")
    if (question.approvalId && resolving.has(question.approvalId)) return t("session.question.sending")
    return disconnected
  }

  // Background tasks: Stop, and showing the card of the call that started one.
  const stopTask = useStopBackgroundTask()
  const running = useMemo(() => runningTasks(transcript.bgtasks), [transcript.bgtasks])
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
  // The card to bring into view next (`n` tells repeats apart), then highlight.
  const [shownCard, setShownCard] = useState<{ id: string; n: number } | null>(null)
  const [highlighted, setHighlighted] = useState<{ id: string; n: number } | null>(null)
  useEffect(() => {
    if (!highlighted) return
    const timer = window.setTimeout(() => setHighlighted(null), CARD_HIGHLIGHT_MS)
    return () => window.clearTimeout(timer)
  }, [highlighted])
  /** Shows the card of the call that started a task; false when the view has none. */
  const showTaskCard = (taskId: string) => {
    const call = events.find((e) => e.kind === "tool_call" && e.backgroundTaskId === taskId)
    const place = call ? placeOf(rows, call.id) : null
    if (!call || !place) return false
    updateCards((s) => cardShown(s, call.id, place))
    setShownCard((previous) => ({ id: call.id, n: (previous?.n ?? 0) + 1 }))
    return true
  }
  // Where focus goes when the header's list (or its button) goes away under
  // it, the last task having ended: the composer, else the session's title.
  const title = useRef<HTMLHeadingElement>(null)
  const focusAfterTasks = () => {
    const target = composer.current?.querySelector("textarea") ?? title.current
    target?.focus({ preventScroll: true })
  }
  const bgTaskView: BgTaskView = {
    tasks: transcript.bgtasks,
    stopping: stops.stopping,
    notRunning: stops.notRunning,
    stopDisabledReason: stopped ? t("session.approval.sessionStopped") : disconnected,
    onStop: stopBackgroundTask,
    onShowCard: showTaskCard,
    highlighted: highlighted?.id ?? null,
  }

  // At most one notice above the composer: gone > stopped (instead of it) >
  // broken > worker disconnected. A device offline is only marked in the
  // header.
  let notice = null
  if (session.state === "broken" && !watch.gone) {
    notice = (
      <BrokenCard
        disabledReason={disconnected}
        onContinueWithout={() => act(recover, { sessionId })}
        onStopSession={() => act(stopSession, { sessionId })}
        onContinued={focusComposer}
      />
    )
  } else if (!stopped && !watch.gone && workerDisconnectedAt > 0) {
    notice = (
      <WorkerDisconnectedNotice
        disconnectedAtUnixMs={workerDisconnectedAt}
        turnRunning={busy}
        serverNow={watch.serverNow}
        clockKnown={watch.clockKnown}
      />
    )
  }

  return (
    <BgTaskContext.Provider value={bgTaskView}>
      <div className="flex h-full min-h-0 flex-col">
        <PageHeader
          actions={
            <>
              <BgTaskIndicator
                tasks={running}
                serverNow={watch.serverNow}
                onShowCard={showTaskCard}
                onEmptied={focusAfterTasks}
              />
              {/* The session's repository state will sit beside its Ledger. */}
              <LedgerButton ref={ledgerButton} status={session.ledger} onOpen={() => openLedger(true)} />
              <DeviceMark device={session.device} offline={deviceOffline} className="hidden @4xl:inline-flex" />
              <SessionPermissionMode mode={session.permissionMode} className="hidden px-1 @4xl:flex" />
              <SessionProviderPicker
                className="max-w-44"
                providerId={session.providerId}
                providers={providers.data}
                stopped={stopped || watch.gone}
                disabledReason={providerBlocked}
                open={providerOpen}
                onOpenChange={setProviderOpen}
                onChange={(providerId) => {
                  setActionError(null)
                  changeProvider.mutate(
                    { sessionId, providerId },
                    { onError: (error) => setActionError(new ProviderChangeError(error)) },
                  )
                }}
              />
              {/* In a narrow header, the folder's badge and banner already say it. */}
              {deviceOffline && !waitsForFolder && (
                <span className="flex shrink-0 @4xl:hidden">
                  <OfflineMark device={session.device} />
                </span>
              )}
              {!watch.gone && (
                <SessionMenu
                  sessionId={sessionId}
                  projectId={project.projectId}
                  ledger={session.ledger}
                  stopped={stopped}
                  disabledReason={disconnected}
                  onStopSession={() => act(stopSession, { sessionId })}
                />
              )}
            </>
          }
        >
          <Link
            to={projectPath(project.projectId)}
            className="hidden shrink-0 rounded-sm text-muted-foreground outline-none hover:text-foreground focus-visible:ring-2 focus-visible:ring-ring/50 @2xl:inline"
          >
            {project.name}
          </Link>
          <span className="hidden text-muted-foreground @2xl:inline" aria-hidden>
            /
          </span>
          <h1 ref={title} tabIndex={-1} className="min-w-0 truncate font-medium outline-none">{sessionTitle(session.title)}</h1>
          {waitsForFolder && session.state !== "broken" ? (
            <WorkspaceBadge workspace={workspace} />
          ) : (
            <StatusBadge state={state} />
          )}
        </PageHeader>

        <SessionLedgerSheet
          open={ledgerOpen}
          onOpenChange={openLedger}
          onCloseAutoFocus={ledgerCloseFocus}
          sessionId={sessionId}
          projectId={project.projectId}
          turnRunning={busy}
          deviceOffline={deviceOffline}
        />
        <ConnectionBanner connection={connection} noticed={watch.lossNoticed} onRetryNow={watch.retryNow} />
        <span aria-live="polite" className="sr-only" data-workspace-announcement>
          {announcement}
        </span>
        {waitsForFolder && (
          <WorkspaceBanner
            workspace={workspace}
            serverNow={watch.serverNow}
            retryDisabledReason={disconnected}
            retrying={retryWorkspace.isPending}
            onRetry={() => {
              setActionError(null)
              retryWorkspace.mutate({ sessionId }, { onError: setActionError, onSuccess: focusComposer })
            }}
          />
        )}

        <CodePreviewProvider>
          <CodeScrollContext.Provider value={codeScroll}>
            <Conversation className="min-h-0">
              <ConversationContent className="mx-auto w-full max-w-3xl gap-6 px-4 pt-6 pb-16">
                {events.length === 0 ? (
                  // A session with turns is loading its history: blank, not "no messages".
                  session.turnCount === 0 && (
                    <ConversationEmptyState
                      className="min-h-[50vh]"
                      icon={<MessageSquareDashedIcon className="size-8" />}
                      title={t("session.noMessages")}
                      description={t("session.noMessagesHint", { device: session.device })}
                    />
                  )
                ) : (
                  rows.map((row) => {
                    if (row.kind === "tool_group") {
                      return (
                        <ToolGroup
                          key={row.id}
                          id={row.id}
                          items={row.items}
                          toolCalls={row.toolCalls}
                          open={groupOpen(cards, row)}
                          onOpenChange={(open) => updateCards((s) => setGroupOpen(s, row.id, open))}
                          itemOpen={(item) => itemOpen(cards, item, false)}
                          onItemOpenChange={(item, open) => updateCards((s) => setItemOpen(s, item.id, open, false))}
                        />
                      )
                    }
                    const { event, live } = row
                    const card = event.kind === "tool_call" || event.kind === "reasoning"
                    return (
                      <EventItem
                        key={event.id}
                        event={event}
                        open={card ? itemOpen(cards, event, live) : undefined}
                        onOpenChange={card ? (open) => updateCards((s) => setItemOpen(s, event.id, open, live)) : undefined}
                        onPreview={() => updateCards((s) => previewOpened(s, event.id, openTurn))}
                        projectId={project.projectId}
                        deviceName={session.device}
                        actionsDisabledReason={disconnected}
                        approvalDisabledReason={approvalBlocked}
                        questionDisabledReason={questionBlocked}
                        interruptedActions={
                          event.id === interruptId
                            ? {
                                onRetry: () => {
                                  const text = interruptedTurnInput(events)
                                  if (text !== null) send(text)
                                  focusComposer()
                                },
                                onContinue: () => {
                                  send(t("session.continuePrompt"))
                                  focusComposer()
                                },
                                disabledReason: disconnected,
                              }
                            : undefined
                        }
                        onRetrySend={(clientMsgId) => {
                          outbox.retry(clientMsgId).catch(() => {})
                        }}
                        onDecide={(approvalId, approve) => act(resolveApproval, { sessionId, approvalId, approve })}
                        onResolveQuestion={resolveQuestion}
                      />
                    )
                  })
                )}
                <KeepPlaceOnRegroup turn={openTurn === null ? null : transcript.turnNo} />
                {showsTurnFailure(transcript, session, busy) && <TurnErrorRow message="" />}
                {showWorking && (
                  <div className="text-sm">
                    <Shimmer>{t("session.working")}</Shimmer>
                  </div>
                )}
                {waiting && (
                  <QueueNotice
                    reason={queueReason}
                    provider={provider}
                    onChangeProvider={providerBlocked === null ? () => setProviderOpen(true) : undefined}
                  />
                )}
                {session.viewTruncated && (
                  <p className="flex items-start gap-1.5 text-xs text-muted-foreground">
                    <FileWarningIcon className="mt-px size-3 shrink-0" aria-hidden />
                    {t("session.viewFull")}
                  </p>
                )}
              </ConversationContent>
              <ConversationScrollButton aria-label={t("session.scrollToLatest")} />
              <KeepBottomOnShrink />
              <BringCardIntoView target={shownCard} onShown={setHighlighted} />
            </Conversation>
          </CodeScrollContext.Provider>
        </CodePreviewProvider>

        <div ref={composer} className="mx-auto flex w-full max-w-3xl shrink-0 flex-col gap-2 px-4 pb-4">
          {actionError !== null && (
            <p role="alert" className="px-1 text-sm text-destructive">
              {actionErrorMessage(actionError, stopped)}
            </p>
          )}
          {notice}
          {watch.gone ? (
            <GoneNotice />
          ) : stopped ? (
            <StoppedNotice />
          ) : (
            <SessionPrompt
              busy={busy}
              sendDisabledReason={disconnected}
              disabledReason={session.state === "broken" ? t("session.broken.composerDisabled") : null}
              onSend={send}
              onStop={() => act(interrupt, { sessionId })}
            />
          )}
          {waitsForFolder && <WorkspaceComposerNote />}
        </div>
      </div>
    </BgTaskContext.Provider>
  )
}

/** How long a card shown from elsewhere (a background task's line or list) stays highlighted. */
const CARD_HIGHLIGHT_MS = 2_000

/**
 * Brings the tool card `target` names into view once it is rendered open
 * (its group opened with it), the reader's toggle for it focused, and then
 * tells `onShown`, which highlights it. Following the end stops, so the
 * view stays at the card.
 */
function BringCardIntoView({
  target,
  onShown,
}: {
  target: { id: string; n: number } | null
  onShown: (shown: { id: string; n: number }) => void
}) {
  const { stopScroll } = useStickToBottomContext()
  useEffect(() => {
    if (!target) return
    // The group and the card open with this render; their content is laid out by the next frame.
    const frame = window.requestAnimationFrame(() => {
      const card = toolCardElement(target.id)
      if (!card) return
      stopScroll()
      card.scrollIntoView({ block: "center" })
      toolCallTrigger(target.id)?.focus({ preventScroll: true })
      onShown(target)
    })
    return () => window.cancelAnimationFrame(frame)
  }, [target, stopScroll, onShown])
  return null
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
 * What a session waiting for the user waits for, as its view tells: an
 * answer when only questions wait (the server's count includes both).
 */
function waitingFor(
  state: SessionState,
  events: readonly SessionEvent[],
  lapsed: (approval: ApprovalRequest) => boolean,
): SessionState {
  if (state !== "awaiting_approval") return state
  const tools = events.some(
    (e) => e.kind === "tool_call" && e.status === "awaiting_approval" && !(e.approval && lapsed(e.approval)),
  )
  const questions = events.some((e) => e.kind === "question" && e.status === "pending")
  return questions && !tools ? "awaiting_answer" : state
}

/** The time, read again every `intervalMs` while that is set. */
function useNow(intervalMs: number | null): number {
  const [now, tick] = useReducer(() => Date.now(), 0, () => Date.now())
  useEffect(() => {
    if (intervalMs === null) return
    tick()
    const timer = window.setInterval(tick, intervalMs)
    return () => window.clearInterval(timer)
  }, [intervalMs])
  return now
}

/** A failed change of the session's provider, told apart from other actions. */
class ProviderChangeError extends Error {
  constructor(readonly error: unknown) {
    super("provider change failed")
  }
}

/** A failed answer or dismissal of a question, told apart from other actions. */
class QuestionResolveError extends Error {
  constructor(readonly error: unknown) {
    super("question resolve failed")
  }
}

/** Why a session action failed, by the server's answer and whether the session is stopped now. */
function actionErrorMessage(error: unknown, stopped: boolean): string {
  if (error instanceof QuestionResolveError) {
    // Dismissed elsewhere, superseded, or ended by a stop: the stream will say which.
    if (isApiError(error.error, "failed_precondition")) return i18n.t("session.question.noLongerPending")
    return actionErrorMessage(error.error, stopped)
  }
  if (error instanceof ProviderChangeError) {
    const cause = error.error
    if (isApiError(cause, "failed_precondition")) {
      return i18n.t(stopped ? "session.provider.changeFailedStopped" : "session.provider.changeFailedRunning")
    }
    if (isApiError(cause) && cause.field === "provider_id") return i18n.t("validation.providerGone")
    return actionErrorMessage(cause, stopped)
  }
  // Stopped, no longer broken, an approval that expired: the view is behind.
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
 * providers on the Devices page for a provider's limit, workers or
 * secrets, another provider for a deleted one, the Devices page for a
 * missing agent.
 */
function QueueNotice({
  reason,
  provider,
  onChangeProvider,
}: {
  reason: QueueReason
  provider: ModelProvider | undefined
  onChangeProvider?: () => void
}) {
  const { t } = useTranslation()
  if (reason === "unspecified") return <p className="text-sm text-muted-foreground">{t("session.queued")}</p>
  const action = "rounded-sm text-foreground underline underline-offset-4 outline-none hover:text-primary focus-visible:ring-2 focus-visible:ring-ring/50"
  return (
    <p role="status" data-queue-reason={reason} className="flex items-start gap-2 text-sm text-muted-foreground">
      <HourglassIcon className="mt-0.5 size-3.5 shrink-0" aria-hidden />
      <span className="min-w-0">
        {queueReasonText(reason, provider)}{" "}
        {fixedOnProvidersSection(reason) && (
          <Link to="/devices#providers" className={action}>
            {t("session.queue.openProviders")}
          </Link>
        )}
        {reason === "agent_not_installed" && (
          <Link to="/devices" className={action}>
            {t("session.queue.openDevices")}
          </Link>
        )}
        {reason === "provider_deleted" && onChangeProvider && (
          <button type="button" className={action} onClick={onChangeProvider}>
            {t("session.provider.change")}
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
