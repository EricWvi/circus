import { isCodexApproval } from "@/lib/session-events/codex"

import { CodexApprovalCard, CodexApprovalResolved } from "./codex-approval"
import { CodexItemCard, CodexRetryRow, CodexReviewNote } from "./codex-item"
import { EventItem } from "./event-list"
import { QuestionCard } from "./question-card"

// The Codex renderer: the session view of a Codex session shows its events
// through `CodexEventItem`, which draws Codex's own items (commands, file
// changes, MCP calls, web searches, plans, items it has no card for), the
// errors Codex retries, its auto-reviews, its approvals and its questions,
// and leaves everything else, which Codex sessions share with Claude
// Code's (text, reasoning, turn boundaries, notes), to `EventItem`.

type EventItemProps = Parameters<typeof EventItem>[0]

/** A view event of a Codex session, with the props any event gets. */
export function CodexEventItem(props: EventItemProps) {
  const { event } = props
  const actionsBlocked = props.actionsDisabledReason ?? null
  switch (event.kind) {
    case "codex_item":
      return <CodexItemCard event={event} open={props.open} onOpenChange={props.onOpenChange} onPreview={props.onPreview} />
    case "codex_retry":
      return <CodexRetryRow event={event} />
    case "codex_review":
      return <CodexReviewNote event={event} />
    case "tool_call": {
      const approval = event.approval
      if (!approval || !isCodexApproval(event)) break
      if (event.status === "awaiting_approval" && !approval.decision) {
        return (
          <CodexApprovalCard
            event={event}
            deviceName={props.deviceName}
            disabledReason={props.approvalDisabledReason ? props.approvalDisabledReason(approval) : actionsBlocked}
            onDecide={(d) => props.onDecide(approval.approvalId, d === "approved")}
          />
        )
      }
      return <CodexApprovalResolved event={event} open={props.open} onOpenChange={props.onOpenChange} onPreview={props.onPreview} />
    }
    case "question": {
      const approvalId = event.approvalId ?? ""
      return (
        <QuestionCard
          event={event}
          agent="codex"
          disabledReason={props.questionDisabledReason ? props.questionDisabledReason(event) : actionsBlocked}
          turnRunning={props.turnRunning}
          onAnswer={(answers) => props.onResolveQuestion(approvalId, answers)}
          onDismiss={() => props.onResolveQuestion(approvalId, null)}
        />
      )
    }
  }
  return <EventItem {...props} />
}
