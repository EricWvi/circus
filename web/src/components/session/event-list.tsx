import {
  ArrowRightLeftIcon,
  CheckIcon,
  CircleAlertIcon,
  CircleSlashIcon,
  FileWarningIcon,
  FolderCheckIcon,
  FolderClockIcon,
  FolderSyncIcon,
  FolderXIcon,
  GitMergeIcon,
  LockIcon,
  ShieldIcon,
  SquareIcon,
  TriangleAlertIcon,
  ZapIcon,
  ZapOffIcon,
} from "lucide-react"
import { useState } from "react"
import { useTranslation } from "react-i18next"

import type { AgentKind, WorkspaceStatus } from "@/api/types"
import { Message, MessageContent, MessageResponse } from "@/components/ai-elements/message"
import { CopyButton } from "@/components/copy-button"
import { DevOnly } from "@/components/dev-only"
import { DisabledReason } from "@/components/disabled-reason"
import { DecisionLinks, DecisionRefArea } from "@/components/ledger/decision-links"
import { Button } from "@/components/ui/button"
import { Spinner } from "@/components/ui/spinner"
import { useModelNames } from "@/hooks/use-models"
import type {
  ApprovalRequest,
  LedgerEvent,
  NoteEvent,
  NoteKind,
  QuestionAnswer,
  QuestionEvent,
  SendFailure,
  SessionEvent,
  SessionReadOnlyEvent,
  SettingChangedEvent,
  UserMessageEvent,
} from "@/lib/types"
import { agentName, agentProductName } from "@/lib/agent-name"
import { settingChangedText } from "@/lib/session-settings"
import { developerOnlyRow, isTurnErrorCode } from "@/lib/turn-errors"
import { parseAgentNotification } from "@/lib/agent-sessions"
import { cn } from "@/lib/utils"
import { workspaceEventText } from "@/lib/workspace"

import { AgentStoppedCard } from "./agent-note"
import { ApprovalCard } from "./approval-card"
import { BgTaskEndRow } from "./bgtask"
import { MESSAGE_ROW, MessageActionsBar, MessageTime } from "./message-actions"
import { NoteDisclosure } from "./note-disclosure"
import { PeerMessageCard } from "./peer-note"
import { QuestionAnswerMessage, QuestionCard } from "./question-card"
import { CliNoticeRow, CompactionRow, ModelRefusalRow, ModelSwitchRow, RateLimitRow } from "./sdk-rows"
import { ThinkingBlock } from "./thinking-block"
import { ToolCall } from "./tool-call"
import { UserMessage } from "./user-message"


/**
 * The end of a turn that failed (`turn`), or of one that couldn't start
 * (`start`): why, in the UI's words, when its code names a cause the user
 * can do something about; only that it failed otherwise. The worker's or
 * CLI's own message, about what went wrong inside, follows in developer
 * mode.
 */
export function TurnErrorRow({
  scope,
  message,
  code,
  agent,
}: {
  scope: "turn" | "start"
  message: string
  code: string
  agent: AgentKind
}) {
  const { t } = useTranslation()
  const known = isTurnErrorCode(code)
  const reason = known ? t(`session.turnErrorCode.${code}`, { product: agentProductName(agent) }) : ""
  let line: string
  if (scope === "start") line = known ? t("session.turnNotStarted", { reason }) : t("session.turnNotStartedPlain")
  else line = known ? t("session.turnError", { reason }) : t("session.turnFailed")
  return (
    <p className="flex items-start gap-1.5 text-xs text-destructive" data-turn-error={known ? code : ""} data-error-scope={scope}>
      <CircleAlertIcon className="mt-px size-3 shrink-0" aria-hidden />
      <span className="min-w-0 break-words">
        {line}
        {message && (
          <DevOnly>{t(known ? "common.detailAfterSentence" : "common.detailAfterClause", { detail: message })}</DevOnly>
        )}
      </span>
    </p>
  )
}

/** The codes of a step's error that the UI words (`session.stepError`). */
const stepErrorCodes = [
  "approval_request_failed",
  "question_request_failed",
  "event_too_large",
  "model_switch_failed",
  "effort_switch_failed",
] as const
const isStepErrorCode = (code: string): code is (typeof stepErrorCodes)[number] =>
  (stepErrorCodes as readonly string[]).includes(code)

/**
 * Something failed inside a turn that goes on: one quiet line, like the
 * conversation's other notices, saying what in the UI's words by its code
 * (only that something went wrong without one). The worker's own message
 * follows in developer mode.
 */
export function StepErrorRow({ message, code }: { message: string; code: string }) {
  const { t } = useTranslation()
  const key = isStepErrorCode(code) ? code : "other"
  return (
    <p className="flex items-start gap-1.5 text-xs text-muted-foreground" data-step-error={key}>
      <CircleAlertIcon className="mt-px size-3 shrink-0" aria-hidden />
      <span className="min-w-0 [overflow-wrap:anywhere]">
        {t(`session.stepError.${key}`)}
        {message && <DevOnly>{t("common.detailAfterSentence", { detail: message })}</DevOnly>}
      </span>
    </p>
  )
}

/** What the row of an interrupted turn offers while the turn can still be redone. */
export interface InterruptedTurnActions {
  onRetry: () => void
  onContinue: () => void
  /** Why the buttons can't be used right now; null when they can. */
  disabledReason: string | null
}

// The message box shrinks to its text, so clipping it would cut off what
// glyphs draw past their advance (the last letter of italic text). Code
// blocks and tables scroll in their own boxes; long words wrap instead.
const ASSISTANT_CONTENT = "overflow-visible break-words"

/**
 * "Turn interrupted", with Retry and Continue while the turn can be redone.
 * Either button works once: both disable as soon as one is used.
 */
function InterruptedTurnRow({ actions }: { actions?: InterruptedTurnActions }) {
  const { t } = useTranslation()
  const [used, setUsed] = useState(false)
  const disabled = used || actions?.disabledReason != null
  const use = (action: () => void) => () => {
    if (disabled) return
    setUsed(true)
    action()
  }
  return (
    <div className="flex flex-wrap items-center gap-x-3 gap-y-2 border px-3 py-2 text-sm">
      <span className="flex min-w-0 flex-1 items-center gap-2">
        <TriangleAlertIcon className="size-4 shrink-0 text-muted-foreground" aria-hidden />
        {t("session.turnInterrupted")}
      </span>
      {actions && (
        <span className="flex gap-2">
          <DisabledReason reason={actions.disabledReason}>
            <Button variant="outline" size="sm" disabled={disabled} onClick={use(actions.onRetry)}>
              {t("session.retry")}
            </Button>
          </DisabledReason>
          <DisabledReason reason={actions.disabledReason}>
            <Button size="sm" disabled={disabled} onClick={use(actions.onContinue)}>
              {t("session.continue")}
            </Button>
          </DisabledReason>
        </span>
      )}
    </div>
  )
}

const noteKeys = {
  previous_turn_interrupted: "session.note.previousTurnInterrupted",
  recovered_call: "session.note.recoveredCall",
  call_notice: "session.note.callNotice",
  lost_bgtask: "session.note.lostBgtask",
  bgtask_stopped: "session.note.bgtaskStopped",
  history_missing: "session.note.historyMissing",
  ledger_problems: "session.note.ledgerProblems",
  ledger_merged: "session.note.ledgerMerged",
  ledger_synced: "session.note.ledgerSynced",
  memory_synced: "session.note.memorySynced",
  ledger_discarded: "session.note.ledgerDiscarded",
  agent_stopped: "session.note.agentStopped",
  peer_message: "session.note.peerMessage",
  other: "session.note.other",
} as const satisfies Record<NoteKind, string>

/** Labels of the snapshot notes about memory that use a Ledger note's kind. */
const memoryNoteKeys = {
  ledger_problems: "session.note.memoryProblems",
  ledger_merged: "session.note.memoryMerged",
  ledger_discarded: "session.note.memoryDiscarded",
} as const satisfies Partial<Record<NoteKind, string>>

/**
 * What the worker or control plane told the session's agent: one quiet
 * row, collapsed, that opens to the exact text the agent was sent. A note
 * without text is just the row.
 */
function NoteRow({ event, agent }: { event: NoteEvent; agent: AgentKind }) {
  const { t } = useTranslation()
  // An agent's turn ended: a card of its own, unless its text isn't the note's shape.
  const stopped = event.noteKind === "agent_stopped" ? parseAgentNotification(event.text) : null
  if (stopped) return <AgentStoppedCard notification={stopped} />
  // Another main session's message: a card of its own, its text as it is when it isn't the note's shape.
  if (event.noteKind === "peer_message") return <PeerMessageCard text={event.text} />
  // The collector's notes about memory use the Ledger's kinds but say memory.
  const key = (event.memory && memoryNoteKeys[event.noteKind as keyof typeof memoryNoteKeys]) || noteKeys[event.noteKind]
  return <NoteDisclosure label={t(key, { agent: agentName(agent) })} text={event.text} />
}

/** A recorded change of the session's folder: one quiet line in the conversation. */
export function WorkspaceRow({ workspace }: { workspace: WorkspaceStatus }) {
  let icon = <FolderClockIcon className="mt-px size-3 shrink-0" aria-hidden />
  if (workspace.state === "ready") icon = <FolderCheckIcon className="mt-px size-3 shrink-0" aria-hidden />
  else if (workspace.state === "preparing") icon = <FolderSyncIcon className="mt-px size-3 shrink-0" aria-hidden />
  else if (workspace.state === "failed") icon = <FolderXIcon className="mt-px size-3 shrink-0 text-destructive" aria-hidden />
  const row = (
    <p className="flex items-start gap-1.5 text-xs text-muted-foreground">
      {icon}
      <span className="min-w-0 [overflow-wrap:anywhere]">{workspaceEventText(workspace)}</span>
    </p>
  )
  // How the folder was made ready is a detail for developer mode; a failure stays for everyone.
  return workspace.state === "ready" ? <DevOnly block>{row}</DevOnly> : row
}

/**
 * The session's permission mode, model, speed or effort runs other than
 * the user chose: the CLI refused a change or made one itself. One quiet
 * line, a model by its name as the user's workers named it, with the
 * CLI's reason, when it gave one, in developer mode.
 */
export function SettingChangedRow({ event, agent }: { event: SettingChangedEvent; agent: AgentKind }) {
  const { t } = useTranslation()
  // The CLI's reason is its own code or error text: for developers.
  const reason = event.reason.trim()
  let Icon = ShieldIcon
  if (event.setting === "speed") Icon = event.effective === "standard" ? ZapOffIcon : ZapIcon
  else if (event.setting === "model" || event.setting === "effort") Icon = ArrowRightLeftIcon
  return (
    <p className="flex items-start gap-1.5 text-xs text-muted-foreground" data-setting-changed={event.setting}>
      <Icon className="mt-px size-3 shrink-0" aria-hidden />
      <span className="min-w-0 [overflow-wrap:anywhere]">
        {event.setting === "model" ? <ModelChangedText event={event} agent={agent} /> : settingChangedText(event, agent)}
        {reason && <DevOnly>{t("common.detailAfterClause", { detail: reason })}</DevOnly>}
      </span>
    </p>
  )
}

/** A model setting's line: its names as the user's workers named them, once they have loaded; the ids until then. */
function ModelChangedText({ event, agent }: { event: SettingChangedEvent; agent: AgentKind }) {
  const nameOf = useModelNames()
  return settingChangedText(event, agent, (id) => nameOf(id).name)
}

/** A recorded merge or discard of the session's Ledger changes: one quiet line, the new decisions linked. */
export function LedgerRow({ event, projectId }: { event: LedgerEvent; projectId: string }) {
  const { t } = useTranslation()
  if (event.change === "discarded") {
    return (
      <p className="flex items-start gap-1.5 text-xs text-muted-foreground" data-ledger-event="discarded">
        <CircleSlashIcon className="mt-px size-3 shrink-0" aria-hidden />
        <span className="min-w-0 [overflow-wrap:anywhere]">
          {event.reason
            ? t("session.ledgerDiscarded", { reason: event.reason })
            : t("session.ledgerDiscardedNoReason")}
        </span>
      </p>
    )
  }
  return (
    <DecisionRefArea>
      <p className="flex items-start gap-1.5 text-xs text-muted-foreground" data-ledger-event="merged">
        <GitMergeIcon className="mt-px size-3 shrink-0" aria-hidden />
        <span className="min-w-0 [overflow-wrap:anywhere]">
          {event.numbers.length > 0 ? (
            <>
              {t("session.ledgerMerged")}
              <DecisionLinks projectId={projectId} numbers={event.numbers} />
            </>
          ) : (
            t("session.ledgerMergedNoNumbers")
          )}
        </span>
      </p>
    </DecisionRefArea>
  )
}

const readOnlyLines = {
  transcript_full: "session.readOnly.line",
  shutdown: "session.readOnly.shutdownLine",
  codex_thread_lost: "session.readOnly.codexThreadLostLine",
} as const satisfies Record<SessionReadOnlyEvent["reason"], string>

const failureKeys = {
  too_many: "session.delivery.tooMany",
  too_many_attachments: "session.delivery.tooManyAttachments",
  attachments_invalid: "session.delivery.attachmentsInvalid",
  attachments_too_long: "session.delivery.attachmentsTooLong",
  read_only: "session.delivery.readOnly",
  unreachable: "session.delivery.unreachable",
  model_unavailable: "session.delivery.modelUnavailable",
  other: "session.delivery.other",
} as const satisfies Record<SendFailure, string>

/**
 * How far a sent message has come, quietly under its bubble: sending, sent
 * (the server has it; the agent hasn't received it yet), its attachments
 * being moved to the device, or failed with a retry. Nothing once the
 * agent received it.
 */
function Delivery({ event, onRetry }: { event: UserMessageEvent; onRetry: () => void }) {
  const { t } = useTranslation()
  const line = "flex items-center justify-end gap-1.5 text-xs text-muted-foreground"
  if (event.transferring && event.delivery !== "delivered") {
    return (
      <p className={line} role="status" data-attachment-transfer>
        <Spinner className="size-3" aria-hidden />
        {t("session.delivery.transferring")}
      </p>
    )
  }
  switch (event.delivery) {
    case "delivered":
      return null
    case "sending":
      return (
        <p className={line}>
          <Spinner className="size-3" aria-hidden />
          {t("session.delivery.sending")}
        </p>
      )
    case "accepted":
      return (
        <p className={line}>
          <CheckIcon className="size-3" aria-hidden />
          {t("session.delivery.accepted")}
        </p>
      )
    case "not_kept":
      return (
        <p className={`${line} text-right text-pretty`}>
          <CheckIcon className="size-3 shrink-0" aria-hidden />
          {t("session.delivery.notKept")}
        </p>
      )
    case "failed":
      return (
        <div role="alert" className="flex flex-wrap items-center justify-end gap-x-2 gap-y-1 text-xs text-destructive">
          <CircleAlertIcon className="size-3 shrink-0" aria-hidden />
          <span>{t(failureKeys[event.failure ?? "other"])}</span>
          <Button variant="outline" size="xs" onClick={onRetry}>
            {t("session.retry")}
          </Button>
        </div>
      )
  }
}

export function EventItem({
  event,
  agent,
  projectId,
  deviceName,
  actionsDisabledReason = null,
  approvalDisabledReason = () => actionsDisabledReason,
  questionDisabledReason = () => actionsDisabledReason,
  interruptedActions,
  open,
  onOpenChange,
  onPreview,
  onRetrySend,
  onDecide,
  onResolveQuestion,
}: {
  event: SessionEvent
  /** The agent that runs the session: the sentences about it name it. */
  agent: AgentKind
  /** Whether a tool card or thinking block is open; its own default when unset. */
  open?: boolean
  onOpenChange?: (open: boolean) => void
  /** A tool card's block was enlarged. */
  onPreview?: () => void
  /** The session's project, whose Ledger decisions it links to. */
  projectId: string
  /** Device the session's tools execute on. */
  deviceName: string
  /** Why actions can't be used right now; null when they can. */
  actionsDisabledReason?: string | null
  /** Why this approval can't be decided (any more); null when it can. */
  approvalDisabledReason?: (approval: ApprovalRequest) => string | null
  /** Why this question can't be answered or dismissed (any more); null when it can. */
  questionDisabledReason?: (question: QuestionEvent) => string | null
  /** A turn of the session runs (as the view shows it); Codex's async questions tell it. */
  turnRunning?: boolean
  /** Only for the latest interrupted turn, while the session is interrupted. */
  interruptedActions?: InterruptedTurnActions
  /** Sends a failed message again. */
  onRetrySend: (clientMsgId: string) => void
  /** Decides a tool approval. */
  onDecide: (approvalId: string, approve: boolean) => void
  /** Answers a question, or dismisses it (`answers` null). */
  onResolveQuestion: (approvalId: string, answers: QuestionAnswer[] | null) => void
}) {
  const { t } = useTranslation()
  switch (event.kind) {
    case "user_message":
      return (
        <UserMessage
          text={event.text}
          attachments={event.attachments}
          unsent={event.delivery === "sending" || event.delivery === "failed"}
          at={event.at}
          sender={event.sender}
          // A message from an agent's main session: how far it came is the main session's business.
          footer={event.sender ? undefined : <Delivery event={event} onRetry={() => onRetrySend(event.clientMsgId)} />}
        />
      )
    case "assistant_text":
      if (!event.text) return null
      if (event.narration) {
        // Claude's prose, as the API summarized it: no actions, no time.
        return (
          <Message from="assistant" data-narration>
            <MessageContent className={ASSISTANT_CONTENT}>
              <MessageResponse isAnimating={event.streaming}>{event.text}</MessageResponse>
            </MessageContent>
          </Message>
        )
      }
      if (event.unsaved) {
        return (
          <div className="flex flex-col gap-2">
            <Message from="assistant" className="opacity-55">
              <MessageContent className={ASSISTANT_CONTENT}>
                <MessageResponse>{event.text}</MessageResponse>
              </MessageContent>
            </Message>
            <p className="flex items-center gap-1.5 text-xs text-muted-foreground">
              <CircleSlashIcon className="size-3 shrink-0" aria-hidden />
              {t("session.unsaved", { agent: agentName(agent) })}
            </p>
          </div>
        )
      }
      if (event.failed) {
        // The CLI's own error (a rejected API key, say), not the model's answer.
        return (
          <Message from="assistant" data-failed>
            <MessageContent
              className={cn(
                ASSISTANT_CONTENT,
                "border border-destructive/40 bg-destructive/5 px-3 py-2 group-[.is-assistant]:text-destructive",
              )}
            >
              <MessageResponse>{event.text}</MessageResponse>
            </MessageContent>
          </Message>
        )
      }
      return (
        <div className={cn(MESSAGE_ROW, "flex flex-col gap-1")} data-assistant-text>
          <Message from="assistant">
            <MessageContent className={ASSISTANT_CONTENT}>
              <MessageResponse isAnimating={event.streaming}>{event.text}</MessageResponse>
            </MessageContent>
          </Message>
          {event.streaming ? (
            // No copy or time of a partial text; its place is kept, so
            // nothing moves when the text is done.
            <div className="h-6" aria-hidden />
          ) : (
            // The copy icon in line with the text's left edge.
            <MessageActionsBar className="-ml-1.5 gap-1.5">
              <CopyButton text={event.text} />
              <MessageTime at={event.at} />
            </MessageActionsBar>
          )}
        </div>
      )
    case "turn_stopped":
      return (
        <p className="flex items-center gap-1.5 text-xs text-muted-foreground">
          <SquareIcon className="size-2.5 shrink-0" aria-hidden />
          {t("session.turnStopped")}
        </p>
      )
    case "turn_interrupted":
      return <InterruptedTurnRow actions={interruptedActions} />
    case "session_read_only":
      return (
        <p className="flex items-center gap-1.5 text-xs text-muted-foreground" data-session-read-only={event.reason}>
          <LockIcon className="size-3 shrink-0" aria-hidden />
          {t(readOnlyLines[event.reason])}
        </p>
      )
    case "history_gap":
      return (
        <div className="flex items-center gap-3 text-xs text-muted-foreground">
          <span className="h-0 flex-1 border-t border-dashed" aria-hidden />
          <span className="max-w-[80%] text-center text-pretty">{t("session.historyGap", { agent: agentName(agent) })}</span>
          <span className="h-0 flex-1 border-t border-dashed" aria-hidden />
        </div>
      )
    case "reasoning":
      return <ThinkingBlock event={event} open={open} onOpenChange={onOpenChange} />
    case "turn_error": {
      if (event.scope === "step") return <StepErrorRow message={event.message} code={event.code} />
      const row = <TurnErrorRow scope={event.scope} message={event.message} code={event.code} agent={agent} />
      // One red line per failed turn: a further one without a cause the UI words is for developers.
      return developerOnlyRow(event) ? <DevOnly block>{row}</DevOnly> : row
    }
    case "note":
      return <NoteRow event={event} agent={agent} />
    case "workspace":
      return <WorkspaceRow workspace={event.status} />
    case "ledger":
      return <LedgerRow event={event} projectId={projectId} />
    case "setting_changed":
      return <SettingChangedRow event={event} agent={agent} />
    case "truncated":
      return (
        <p className="flex items-center gap-1.5 text-xs text-muted-foreground">
          <FileWarningIcon className="size-3 shrink-0" aria-hidden />
          {t("session.truncated")}
        </p>
      )
    case "tool_call": {
      const approval = event.approval
      // Waiting for the user or decided, an approval stays its card.
      if (approval) {
        return (
          <ApprovalCard
            event={event}
            deviceName={deviceName}
            disabledReason={approval.decision ? null : approvalDisabledReason(approval)}
            onDecide={(d) => onDecide(approval.approvalId, d === "approved")}
          />
        )
      }
      return <ToolCall event={event} agent={agent} open={open} onOpenChange={onOpenChange} onPreview={onPreview} />
    }
    case "question": {
      const approvalId = event.approvalId ?? ""
      return (
        <QuestionCard
          event={event}
          agent={agent}
          disabledReason={questionDisabledReason(event)}
          onAnswer={(answers) => onResolveQuestion(approvalId, answers)}
          onDismiss={() => onResolveQuestion(approvalId, null)}
        />
      )
    }
    case "question_answer":
      return <QuestionAnswerMessage event={event} />
    case "bgtask_ended":
      return <BgTaskEndRow event={event} />
    case "compaction":
      return <CompactionRow event={event} />
    case "rate_limit":
      return <RateLimitRow event={event} />
    case "model_switch":
      return <ModelSwitchRow event={event} />
    case "model_refusal":
      return <ModelRefusalRow event={event} />
    case "cli_notice":
      return <CliNoticeRow event={event} />
    case "codex_item":
    case "codex_retry":
    case "codex_review":
      // Only a Codex session has these; its renderer (`CodexEventItem`) shows them.
      return null
  }
}
