import { FileWarningIcon, HourglassIcon } from "lucide-react"
import { useEffect, useMemo, type ReactNode } from "react"
import { useTranslation } from "react-i18next"
import { Link } from "react-router"
import { useStickToBottomContext } from "use-stick-to-bottom"

import type { AgentKind, SessionDetails } from "@/api/types"
import { CodeScrollContext } from "@/components/ai-elements/code-preview-context"
import { Conversation, ConversationContent, ConversationScrollButton } from "@/components/ai-elements/conversation"
import { Shimmer } from "@/components/ai-elements/shimmer"
import { DevOnly } from "@/components/dev-only"
import { useDeveloperMode } from "@/hooks/use-developer-mode"
import { useModelNames } from "@/hooks/use-models"
import { useSeconds } from "@/hooks/use-seconds"
import { LIBRARY_SESSIONS_PATH } from "@/lib/library"
import { queueReasonFix, queueReasonText, queueResetsTitle, type QueueState } from "@/lib/queue-reason"
import { serverNow } from "@/lib/server-clock"
import { requestLines } from "@/lib/session-events/api-requests"
import { codexCardOpens } from "@/lib/session-events/codex"
import { anchoredLines } from "@/lib/session-events/keepalives"
import { retryReason, type LiveActivity } from "@/lib/session-events/sdk-notices"
import { groupOpen, itemOpen, previewOpened, setGroupOpen, setItemOpen } from "@/lib/session-events/tool-cards"
import type { Transcript } from "@/lib/session-events/transcript"
import { showsTurnFailure } from "@/lib/session-state"
import type { ApprovalRequest, QuestionAnswer, QuestionEvent } from "@/lib/types"
import { cn } from "@/lib/utils"
import { codeScrollMemory, useToolCards } from "@/state/tool-cards"

import { CodexEventItem } from "./codex-event"
import { EventItem, TurnErrorRow, type InterruptedTurnActions } from "./event-list"
import { KeepPlaceOnRegroup } from "./keep-place"
import { AlwaysShowMessageActions, CONVERSATION_COLUMN } from "./message-actions"
import { CodexTurnUsageLine, KeepaliveAttemptLine, RequestUsageLine } from "./request-usage"
import { ToolGroup } from "./tool-group"
import { CONVERSATION_GAP, UnreadLine } from "./unread-line"
import type { ConversationModel } from "./use-conversation"

/** What the rows of a conversation let the user do, and why they can't now. */
export interface ConversationRowActions {
  /** Why actions can't be used right now; null when they can. */
  actionsDisabledReason: string | null
  approvalDisabledReason: (approval: ApprovalRequest) => string | null
  questionDisabledReason: (question: QuestionEvent) => string | null
  /** Retry and Continue under the row of the interrupted turn `eventId`; none elsewhere. */
  interruptedActions?: (eventId: string) => InterruptedTurnActions | undefined
  onRetrySend: (clientMsgId: string) => void
  onDecide: (approvalId: string, approve: boolean) => void
  onResolveQuestion: (approvalId: string, answers: QuestionAnswer[] | null) => void
}

/**
 * A session's conversation, as its page and an agent's dialog show it: the
 * column of its rows (each request's usage line under its row in developer
 * mode), what the session does now, why it waits for a worker, following
 * the end and the button back to it, and cards held in place as they open
 * or regroup.
 */
export function SessionConversation({
  session,
  transcript,
  conversation: { events, busy, openTurn, rows },
  projectId,
  actions,
  unreadIndex = null,
  queue,
  viewFull,
  className,
  children,
}: {
  session: SessionDetails
  transcript: Transcript
  conversation: ConversationModel
  projectId: string
  actions: ConversationRowActions
  /** The row the unread line goes before; null for none. */
  unreadIndex?: number | null
  /** Why the session waits for a worker, while it does; null otherwise. */
  queue: { state: QueueState; onChooseModel?: () => void } | null
  /** Its history is full: the view shows only part of it. */
  viewFull: boolean
  /** The room above and below the column's rows: what the view's header and composer need. */
  className: string
  /** After what the session does now and before why it waits: the view's own rows. */
  children?: ReactNode
}) {
  const { t } = useTranslation()
  const { sessionId } = session
  const developerMode = useDeveloperMode()
  const [cards, updateCards] = useToolCards(sessionId)
  const codeScroll = useMemo(() => codeScrollMemory(sessionId), [sessionId])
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

  return (
    <CodeScrollContext.Provider value={codeScroll}>
      <AlwaysShowMessageActions value={developerMode}>
        <Conversation className="min-h-0">
          {/* content-size: the content size setting (index.css). The side
              padding is in rem, the composer's px-4 at any content size, so
              the column's edges line up with the composer's. */}
          <ConversationContent
            className={cn(CONVERSATION_COLUMN, CONVERSATION_GAP, "content-size mx-auto w-full max-w-3xl px-[1rem]", className)}
          >
            {events.length === 0
              ? null
              : rows.flatMap((row, index) => {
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
                    ...(unreadIndex === index ? [<UnreadLine key="unread-line" />] : []),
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
                  const card = event.kind === "tool_call" || event.kind === "reasoning" || codexCardOpens(event)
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
                      projectId={projectId}
                      deviceName={session.device}
                      actionsDisabledReason={actions.actionsDisabledReason}
                      approvalDisabledReason={actions.approvalDisabledReason}
                      questionDisabledReason={actions.questionDisabledReason}
                      turnRunning={busy}
                      interruptedActions={actions.interruptedActions?.(event.id)}
                      onRetrySend={actions.onRetrySend}
                      onDecide={actions.onDecide}
                      onResolveQuestion={actions.onResolveQuestion}
                    />,
                    ...after,
                  ]
                })}
            <KeepPlaceOnRegroup turn={openTurn === null ? null : transcript.turnNo} />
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
            {children}
            {queue && (
              <QueueNotice queue={queue.state} agent={session.agent} model={session.model} onChooseModel={queue.onChooseModel} />
            )}
            {viewFull && (
              <p className="flex items-start gap-1.5 text-xs text-muted-foreground">
                <FileWarningIcon className="line-icon-3" aria-hidden />
                {t("session.viewFull")}
              </p>
            )}
          </ConversationContent>
          <ConversationScrollButton aria-label={t("session.scrollToLatest")} />
          <KeepBottomOnShrink />
        </Conversation>
      </AlwaysShowMessageActions>
    </CodeScrollContext.Provider>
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
      <HourglassIcon className="line-icon-3.5" aria-hidden />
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
