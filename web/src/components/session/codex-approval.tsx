import { ShieldAlertIcon } from "lucide-react"
import { Trans, useTranslation } from "react-i18next"

import { CodeBlock } from "@/components/ai-elements/code-block"
import type { AgentKind } from "@/api/types"
import { agentName } from "@/lib/agent-name"
import type { ToolCallEvent } from "@/lib/types"

import { ApprovalFrame } from "./approval-card"
import { FileChangeBody } from "./codex-item"
import { approvalDisplayLines } from "./tool-labels"
import { Section } from "./tool-section"

// A Codex session's approvals (ask mode). The worker declined Codex's
// request at once and asked the user; the model was told to end its turn.
// Approving gives one retry of the same call. The card takes the declined
// item's place and stays there once decided. It shows what the request
// covers, in Codex's terms: the command, the files (with their diffs once
// the declined item is in the view) or the permissions asked for; a tool
// it doesn't know (none is requested today) by its name and what the
// request shows. The control plane's `display` and `reason` are what it
// shows when the item isn't known.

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
      if (item?.type === "fileChange" && item.changes.length > 0) return <FileChangeBody changes={item.changes} />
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
          <CodeBlock code={args || display} language={args ? "json" : "text"} plain={!args} />
        </Section>
      )
    }
  }
}

/** The approval's question, by its tool. */
function ApprovalTitle({ event, agent, deviceName }: { event: ToolCallEvent; agent: AgentKind; deviceName: string }) {
  const tool = { tool: <span className="font-semibold" /> }
  switch (event.tool) {
    case "commandExecution":
      return <Trans i18nKey="session.codex.approval.command" values={{ device: deviceName }} />
    case "fileChange":
      return <Trans i18nKey="session.codex.approval.fileChange" values={{ device: deviceName }} />
    case "permissions":
      return <Trans i18nKey="session.codex.approval.permissions" values={{ device: deviceName, agent: agentName(agent) }} />
  }
  // A tool Codex's approvals don't name: asked as any other tool.
  return <Trans i18nKey="session.approval.title" values={{ tool: event.tool, device: deviceName }} components={tool} />
}

/** A Codex approval, waiting for the user or decided: what it covers, why, and Approve or Deny, or how it ended. */
export function CodexApprovalCard({
  event,
  agent,
  deviceName,
  disabledReason = null,
  onDecide,
}: {
  event: ToolCallEvent
  /** The agent that runs the session: the sentences about it name it. */
  agent: AgentKind
  deviceName: string
  /** Why the decision can't be made right now; null when it can. */
  disabledReason?: string | null
  onDecide: (decision: "approved" | "denied") => void
}) {
  const { t } = useTranslation()
  return (
    <ApprovalFrame
      event={event}
      icon={ShieldAlertIcon}
      heading={<ApprovalTitle event={event} agent={agent} deviceName={deviceName} />}
      pendingNote={<span className="text-xs text-pretty text-muted-foreground">{t("session.codex.approval.retryNote", { agent: agentName(agent) })}</span>}
      disabledReason={disabledReason}
      onDecide={onDecide}
      data-codex-approval={event.tool}
    >
      <ApprovalBody event={event} />
      <span className="text-pretty text-muted-foreground">
        {event.approval?.reason || t("session.codex.approval.noReason", { agent: agentName(agent) })}
      </span>
    </ApprovalFrame>
  )
}
