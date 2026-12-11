import { ShieldAlertIcon } from "lucide-react"
import { Trans, useTranslation } from "react-i18next"

import { CodeBlock } from "@/components/ai-elements/code-block"
import {
  Confirmation,
  ConfirmationAction,
  ConfirmationActions,
  ConfirmationRequest,
  ConfirmationTitle,
} from "@/components/ai-elements/confirmation"
import { Tool, ToolContent, ToolHeader } from "@/components/ai-elements/tool"
import { DisabledReason } from "@/components/disabled-reason"
import type { CodexItem, CodexItemEvent, ToolCallEvent } from "@/lib/types"

import { CodexItemCard, FileChangeBody } from "./codex-item"
import { TOOL_CALL_ATTRIBUTE } from "./tool-anchors"
import { approvalDisplayLines, codexApprovalTitle } from "./tool-labels"
import { Section } from "./tool-call"
import { toolCallPartState, toToolPartState } from "./tool-state"

// A Codex session's approvals (ask mode). The worker declined Codex's
// request at once and asked the user; the model was told to end its turn.
// Approving gives one retry of the same call. The card shows what the
// request covers, in Codex's terms: the command, the files (with their
// diffs once the declined item is in the view) or the permissions asked
// for; a tool it doesn't know (none is requested today) by its name and
// what the request shows. The control plane's `display` and `reason` are
// what it shows when the item isn't known.

const decisionKeys = {
  approved: "session.tool.approvedRetried",
  denied: "session.tool.deniedByYou",
  expired: "session.tool.approvalExpired",
} as const


/** What the request covers, by its tool. */
function ApprovalBody({ event }: { event: ToolCallEvent }) {
  const { t } = useTranslation()
  const display = event.approval?.display ?? ""
  const item = event.codexItem
  switch (event.tool) {
    case "commandExecution": {
      const command = (item?.type === "commandExecution" && item.command) || display
      return (
        <Section label={t("session.tool.command")}>
          <CodeBlock code={command} language="bash" />
        </Section>
      )
    }
    case "fileChange":
      if (item?.type === "fileChange" && item.changes.length > 0) return <FileChangeBody changes={item.changes} failed={false} />
      return (
        <Section label={t("session.codex.approval.files")}>
          <ul className="flex flex-col gap-1 font-mono text-xs break-all" data-codex-approval-files>
            {approvalDisplayLines(display).map((path, i) => (
              <li key={i}>{path}</li>
            ))}
          </ul>
        </Section>
      )
    case "permissions":
      return (
        <Section label={t("session.codex.approval.permissionsLabel")}>
          <p className="text-sm break-words whitespace-pre-wrap" data-codex-approval-permissions>
            {display}
          </p>
        </Section>
      )
    default: {
      const args =
        item?.type === "mcpToolCall" && item.arguments !== null && item.arguments !== undefined
          ? JSON.stringify(item.arguments, null, 2)
          : ""
      return (
        <Section label={t("session.tool.parameters")}>
          <CodeBlock code={args || display} language={args ? "json" : "log"} plain={!args} />
        </Section>
      )
    }
  }
}

/** The approval's question, by its tool. */
function ApprovalTitle({ event, deviceName }: { event: ToolCallEvent; deviceName: string }) {
  const tool = { tool: <span className="font-semibold" /> }
  switch (event.tool) {
    case "commandExecution":
      return <Trans i18nKey="session.codex.approval.command" values={{ device: deviceName }} />
    case "fileChange":
      return <Trans i18nKey="session.codex.approval.fileChange" values={{ device: deviceName }} />
    case "permissions":
      return <Trans i18nKey="session.codex.approval.permissions" values={{ device: deviceName }} />
  }
  // A tool Codex's approvals don't name: asked as any other tool.
  return <Trans i18nKey="session.approval.title" values={{ tool: event.tool, device: deviceName }} components={tool} />
}

/** A Codex approval while it waits for the user: what it covers, why, and Approve or Deny. */
export function CodexApprovalCard({
  event,
  deviceName,
  disabledReason = null,
  onDecide,
}: {
  event: ToolCallEvent
  deviceName: string
  /** Why the decision can't be made right now; null when it can. */
  disabledReason?: string | null
  onDecide: (decision: "approved" | "denied") => void
}) {
  const { t } = useTranslation()
  return (
    <Confirmation
      approval={{ id: event.id }}
      state={toToolPartState(event.status)}
      className="gap-3 border-foreground"
      data-codex-approval={event.tool}
      {...{ [TOOL_CALL_ATTRIBUTE]: event.id }}
    >
      <ConfirmationRequest>
        <ConfirmationTitle className="flex flex-col gap-3 text-foreground">
          <span className="flex items-center gap-2 font-medium">
            <ShieldAlertIcon className="size-4 shrink-0" />
            <span className="min-w-0 [overflow-wrap:anywhere]">
              <ApprovalTitle event={event} deviceName={deviceName} />
            </span>
          </span>
          <ApprovalBody event={event} />
          <span className="text-pretty text-muted-foreground">
            {event.approval?.reason || t("session.codex.approval.noReason")}
          </span>
          <span className="text-xs text-pretty text-muted-foreground">{t("session.codex.approval.retryNote")}</span>
        </ConfirmationTitle>
      </ConfirmationRequest>
      <ConfirmationActions>
        <DisabledReason reason={disabledReason}>
          <ConfirmationAction variant="outline" disabled={disabledReason !== null} onClick={() => onDecide("denied")}>
            {t("session.approval.deny")}
          </ConfirmationAction>
        </DisabledReason>
        <DisabledReason reason={disabledReason}>
          <ConfirmationAction disabled={disabledReason !== null} onClick={() => onDecide("approved")}>
            {t("session.approval.approve")}
          </ConfirmationAction>
        </DisabledReason>
      </ConfirmationActions>
    </Confirmation>
  )
}

/** The Codex item card a decided approval shows, from the item the request was for. */
const approvalItem = (event: ToolCallEvent, item: CodexItem): CodexItemEvent => ({
  kind: "codex_item",
  id: event.id,
  at: event.at,
  item,
  // The worker declined it; what the user decided is the card's line.
  status: "declined",
})

/**
 * A decided Codex approval (approved for one retry, denied, or expired):
 * the declined item's card when the item is in the view, else a card of
 * what the request covered. The retry, when approved, is a call of its own.
 */
export function CodexApprovalResolved({
  event,
  open,
  onOpenChange,
  onPreview,
  collapsible = true,
}: {
  event: ToolCallEvent
  open?: boolean
  onOpenChange?: (open: boolean) => void
  onPreview?: () => void
  collapsible?: boolean
}) {
  const { t } = useTranslation()
  const decision = event.approval?.decision
  if (event.codexItem) {
    return (
      <CodexItemCard
        event={approvalItem(event, event.codexItem)}
        decision={decision}
        open={open}
        onOpenChange={onOpenChange}
        onPreview={onPreview}
        collapsible={collapsible}
      />
    )
  }
  return (
    <Tool
      className="mb-0"
      defaultOpen
      {...(collapsible ? { open, onOpenChange } : { open: true })}
      {...{ [TOOL_CALL_ATTRIBUTE]: event.id }}
      data-codex-approval-resolved={event.tool}
    >
      <ToolHeader
        collapsible={collapsible}
        type="dynamic-tool"
        toolName={event.tool}
        state={toolCallPartState(event)}
        title={codexApprovalTitle(event, t)}
        className="whitespace-pre"
      />
      <ToolContent className="space-y-3 border-t p-3">
        {decision && <p className="text-xs text-muted-foreground">{t(decisionKeys[decision])}</p>}
        <ApprovalBody event={event} />
      </ToolContent>
    </Tool>
  )
}
