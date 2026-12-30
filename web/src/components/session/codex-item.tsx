import {
  CircleHelpIcon,
  GlobeIcon,
  ListChecksIcon,
  RotateCwIcon,
  ShieldCheckIcon,
  ShieldEllipsisIcon,
  ShieldXIcon,
} from "lucide-react"
import { useTranslation } from "react-i18next"

import { CodeBlock } from "@/components/ai-elements/code-block"
import { MessageResponse } from "@/components/ai-elements/message"
import { getStatusBadge, Tool, ToolContent, ToolHeader, ToolOutput, type ToolState } from "@/components/ai-elements/tool"
import { DevOnly } from "@/components/dev-only"
import { useOpenFile } from "@/components/files/open-file"
import { Badge } from "@/components/ui/badge"
import type { AgentKind } from "@/api/types"
import { agentName } from "@/lib/agent-name"
import { circusToolCall, diffStat, fileChangeDiff, firstChangedLine } from "@/lib/session-events/codex"
import type {
  CodexFileChange,
  CodexItem,
  CodexItemEvent,
  CodexItemStatus,
  CodexRetryEvent,
  CodexReview,
  CodexReviewEvent,
} from "@/lib/types"
import { OUTPUT_PATHS } from "@/lib/text-path-links"
import { cn } from "@/lib/utils"

import { TOOL_CALL_ATTRIBUTE, toolCallTrigger } from "./tool-anchors"
import { CommandOutput } from "./command-output"
import { ToolCall } from "./tool-call"
import { FileName } from "./tool-file"
import { useFileTitle } from "./tool-file-title"
import { codexItemTitle } from "./tool-labels"
import { Section } from "./tool-section"

// The cards of Codex's own items (commands, file changes, MCP calls, web
// searches, plans, items without a card of their own), the errors Codex
// retries and its approval auto-reviews. `codex-event.tsx` routes a Codex
// session's events to them.

/** The header state of an item: a command that exited non-zero failed, whatever its status says. */
function headerState(event: CodexItemEvent): ToolState {
  const { item, status } = event
  if (event.streaming) return "input-available"
  switch (status) {
    case "in_progress":
      return "input-available"
    case "failed":
      return "output-error"
    case "declined":
      return "output-denied"
    case "interrupted":
      return "output-interrupted"
    case "completed":
      if (item.type === "commandExecution" && item.exitCode !== null && item.exitCode !== 0) return "output-error"
      if (item.type === "mcpToolCall" && item.error !== null) return "output-error"
      return "output-available"
  }
}


const statusNotes = {
  declined: "session.codex.declined",
  interrupted: "session.codex.interrupted",
} as const satisfies Partial<Record<CodexItemStatus, string>>

/**
 * A Codex item's card. Commands, file changes and MCP calls are tool
 * cards (open as `open` says); a call of one of circus's own tools the
 * card a Claude Code session shows for it; web searches a line, a plan
 * its Markdown, and an item type this client has no card for a closed
 * card with its JSON. An item an auto-review looked at says how it
 * decided. An item the user was asked about shows as its approval's card
 * (`codex-approval.tsx`) instead.
 */
export function CodexItemCard({
  event,
  agent,
  open,
  onOpenChange,
  onPreview,
  collapsible = true,
}: {
  event: CodexItemEvent
  /** The agent that runs the session: the sentences about it name it. */
  agent: AgentKind
  open?: boolean
  onOpenChange?: (open: boolean) => void
  onPreview?: () => void
  /** False: always open, its header no toggle (the one call of a tool group). */
  collapsible?: boolean
}) {
  const { t } = useTranslation()
  const { item } = event
  // A change of one file opens it in the tab panel from its path in the title.
  const only = item.type === "fileChange" && item.changes.length === 1 ? item.changes[0] : undefined
  const changed = only?.path ?? ""
  const richTitle = useFileTitle(changed === "" ? "" : codexItemTitle(item, t), changed, changed, only ? firstChangedLine(only) : undefined)
  if (item.type === "webSearch") return <WebSearchRow item={item} />
  if (item.type === "plan") return <PlanBlock text={item.text} />
  const circus = circusToolCall(event)
  if (circus) {
    return (
      <ToolCall event={circus} agent={agent} open={open} onOpenChange={onOpenChange} onPreview={onPreview} collapsible={collapsible} />
    )
  }
  const preview = (part: string, title: string) => ({
    id: `${event.id}:${part}`,
    title,
    onOpen: onPreview,
    focusFallback: () => toolCallTrigger(event.id),
  })
  const note =
    event.status === "declined" || event.status === "interrupted" ? statusNotes[event.status] : undefined
  const state = headerState(event)
  const title = codexItemTitle(item, t)
  let body
  switch (item.type) {
    case "commandExecution":
      body = <CommandBody item={item} streaming={event.streaming === true} preview={preview} />
      break
    case "fileChange":
      body = (
        <>
          {event.status === "failed" && (
            <p className="text-xs text-destructive">{t("session.codex.fileChange.failed", { agent: agentName(agent) })}</p>
          )}
          <FileChangeBody changes={item.changes} />
        </>
      )
      break
    case "mcpToolCall":
      body = <McpBody item={item} preview={preview} />
      break
    case "unknown":
      body = <CodeBlock code={item.json} language="json" capHeight scrollLabel={title} preview={preview("json", title)} />
      break
  }
  // An item without a card of its own opens only when asked to.
  const controlled = !collapsible ? { open: true } : item.type !== "unknown" ? { open, onOpenChange } : {}
  return (
    <Tool
      className="mb-0"
      defaultOpen={item.type !== "unknown"}
      {...controlled}
      {...{ [TOOL_CALL_ATTRIBUTE]: event.id }}
      data-codex-item={item.type}
    >
      <ToolHeader
        collapsible={collapsible}
        type="dynamic-tool"
        toolName={item.type}
        state={state}
        title={title}
        richTitle={richTitle ?? undefined}
        className="whitespace-pre"
        badge={
          event.review && (
            <>
              {getStatusBadge(state, t)}
              <ReviewBadge review={event.review} />
            </>
          )
        }
      />
      {/* A command's command and output have paths that open on ⌘/Ctrl+click, as a Bash card's. */}
      <ToolContent className="space-y-3 border-t p-3" {...(item.type === "commandExecution" ? { "data-text-paths": OUTPUT_PATHS } : {})}>
        {note && <p className="text-xs text-muted-foreground">{t(note, { agent: agentName(agent) })}</p>}
        {event.review && <ReviewLine review={event.review} />}
        {event.truncated && (
          <p className="text-xs text-muted-foreground" data-codex-truncated>
            {t("session.codex.truncated")}
          </p>
        )}
        {body}
      </ToolContent>
    </Tool>
  )
}

type PreviewOf = (
  part: string,
  title: string,
) => { id: string; title: string; onOpen?: () => void; focusFallback: () => HTMLElement | null }

/**
 * A command: what ran and where, how it ended (exit code and time), and
 * its output (`CommandOutput`, as on the Bash card). Its output streams in
 * before the command itself is known: only its tail; the durable item's
 * whole output takes its place.
 */
function CommandBody({
  item,
  streaming,
  preview,
}: {
  item: Extract<CodexItem, { type: "commandExecution" }>
  streaming: boolean
  preview: PreviewOf
}) {
  const { t } = useTranslation()
  const failed = item.exitCode !== null && item.exitCode !== 0
  return (
    <>
      {item.command && (
        <Section label={t("session.tool.command")}>
          <CodeBlock code={item.command} language="bash" preview={preview("command", t("session.tool.command"))} />
        </Section>
      )}
      {(item.cwd || item.exitCode !== null || item.durationMs !== null) && (
        <p className="flex flex-wrap gap-x-3 gap-y-1 text-xs text-muted-foreground" data-codex-command-facts>
          {item.cwd && <span className="min-w-0 break-all">{t("session.codex.command.cwd", { cwd: item.cwd })}</span>}
          {item.exitCode !== null && (
            <span className={cn(failed && "text-destructive")} data-exit-code={item.exitCode}>
              {t("session.codex.command.exitCode", { code: item.exitCode })}
            </span>
          )}
          {item.durationMs !== null && (
            <span>{t("session.codex.command.duration", { seconds: (item.durationMs / 1000).toFixed(1) })}</span>
          )}
        </p>
      )}
      {item.output !== "" && (
        <CommandOutput
          output={item.output}
          live={streaming}
          cutNote={item.outputCut ? t("session.codex.command.outputCut") : undefined}
          preview={preview("output", t("session.tool.output"))}
        />
      )}
    </>
  )
}

const kindKeys = {
  add: "session.codex.fileChange.kinds.add",
  delete: "session.codex.fileChange.kinds.delete",
  update: "session.codex.fileChange.kinds.update",
} as const satisfies Record<CodexFileChange["kind"], string>

/** A file change: each file with what happened to it and its diff. */
export function FileChangeBody({ changes }: { changes: readonly CodexFileChange[] }) {
  const { t } = useTranslation()
  return (
    <>
      <ul className="flex flex-col gap-3">
        {changes.map((change, i) => {
          const diff = fileChangeDiff(change)
          const { added, removed } = diffStat(change)
          return (
            <li key={i} className="flex min-w-0 flex-col gap-1.5" data-codex-file={change.kind}>
              <p className="flex min-w-0 flex-wrap items-center gap-x-2 gap-y-1 text-xs">
                <span className="border px-1 text-muted-foreground">{t(kindKeys[change.kind])}</span>
                <ChangedPath path={change.path} line={firstChangedLine(change)} />
                {change.movePath && <MovedTo path={change.movePath} line={firstChangedLine(change)} />}
                <span className="ml-auto shrink-0 font-mono tabular-nums">
                  <span className="text-emerald-700 dark:text-emerald-400">+{added}</span>{" "}
                  <span className="text-destructive">-{removed}</span>
                </span>
              </p>
              {diff !== "" ? (
                <CodeBlock code={diff} language="diff" capHeight scrollLabel={change.path} />
              ) : (
                <p className="text-xs text-muted-foreground">{t("session.codex.fileChange.noDiff")}</p>
              )}
            </li>
          )
        })}
      </ul>
    </>
  )
}

/** A changed file's path, which opens the file in the tab panel where it can, at its first changed line. */
function ChangedPath({ path, line }: { path: string; line?: number }) {
  const open = useOpenFile(path, line)
  return <span className="min-w-0 font-mono break-all">{open ? <FileName text={path} open={open} /> : path}</span>
}

/** Where a moved file went, which opens it in the tab panel where it can, at its first changed line. */
function MovedTo({ path, line }: { path: string; line?: number }) {
  const { t } = useTranslation()
  const text = t("session.codex.fileChange.movedTo", { path })
  const rich = useFileTitle(text, path, path, line)
  return <span className="min-w-0 text-muted-foreground break-all">{rich ?? text}</span>
}

/** An MCP call: its arguments, then its result or error. */
function McpBody({ item, preview }: { item: Extract<CodexItem, { type: "mcpToolCall" }>; preview: PreviewOf }) {
  const { t } = useTranslation()
  const args = item.arguments === null || item.arguments === undefined ? "" : JSON.stringify(item.arguments, null, 2)
  return (
    <>
      {args !== "" && args !== "{}" && (
        <Section label={t("session.tool.parameters")}>
          <CodeBlock code={args} language="json" capHeight scrollLabel={t("session.tool.parameters")} />
        </Section>
      )}
      <ToolOutput
        output={item.error === null ? (item.result ?? undefined) : undefined}
        errorText={item.error ?? undefined}
        preview={preview("output", t("session.tool.result"))}
      />
    </>
  )
}

/** A web search: one quiet line of what Codex looked up or opened. */
function WebSearchRow({ item }: { item: Extract<CodexItem, { type: "webSearch" }> }) {
  const { t } = useTranslation()
  const action = item.action
  let text: string
  if (action?.type === "openPage" && action.url) text = t("session.codex.webSearch.openPage", { url: action.url })
  else if (action?.type === "findInPage" && action.url) {
    text = t("session.codex.webSearch.findInPage", { url: action.url, pattern: action.pattern })
  } else {
    const query = item.query || (action?.type === "search" ? action.queries.join(", ") : "")
    text = query ? t("session.codex.webSearch.search", { query }) : t("session.codex.webSearch.searchNoQuery")
  }
  return (
    <p className="flex items-start gap-1.5 text-xs text-muted-foreground" data-codex-item="webSearch">
      <GlobeIcon className="mt-px size-3 shrink-0" aria-hidden />
      <span className="min-w-0 [overflow-wrap:anywhere]">{text}</span>
    </p>
  )
}

/** Codex's plan: its Markdown, under a heading. */
function PlanBlock({ text }: { text: string }) {
  const { t } = useTranslation()
  return (
    <section className="flex flex-col gap-1.5 rounded-md border px-3 py-2" data-codex-item="plan">
      <h4 className="flex items-center gap-1.5 text-xs font-medium tracking-wide text-muted-foreground uppercase">
        <ListChecksIcon className="size-3.5 shrink-0" aria-hidden />
        {t("session.codex.plan")}
      </h4>
      {/* Outside the prose styles: lists get their markers back here. */}
      <div className="min-w-0 text-sm break-words [&_ol]:my-1 [&_ol]:list-decimal [&_ol]:pl-5 [&_ul]:my-1 [&_ul]:list-disc [&_ul]:pl-5 [&_li]:my-0 [&_li]:py-0">
        <MessageResponse>{text}</MessageResponse>
      </div>
    </section>
  )
}

/** Codex hit an error and retries: a quiet line with its message. */
export function CodexRetryRow({ event, agent }: { event: CodexRetryEvent; agent: AgentKind }) {
  const { t } = useTranslation()
  return (
    <p className="flex items-start gap-1.5 text-xs text-muted-foreground" data-codex-retry>
      <RotateCwIcon className="mt-px size-3 shrink-0" aria-hidden />
      <span className="min-w-0 break-words whitespace-pre-wrap">
        {t("session.codex.retrying", { agent: agentName(agent) })}
        {event.message && <DevOnly>{t("common.detailAfterClause", { detail: event.message })}</DevOnly>}
      </span>
    </p>
  )
}

const reviewIcons = {
  in_progress: ShieldEllipsisIcon,
  approved: ShieldCheckIcon,
  denied: ShieldXIcon,
  timed_out: ShieldXIcon,
  aborted: ShieldXIcon,
  unknown: CircleHelpIcon,
} as const satisfies Record<CodexReview["status"], unknown>

const riskLevels = ["low", "medium", "high", "critical"] as const

/** How an auto-review stands, as a small badge: under way, approved, denied, timed out or stopped. */
export function ReviewBadge({ review }: { review: CodexReview }) {
  const { t } = useTranslation()
  const Icon = reviewIcons[review.status]
  const refused = review.status === "denied" || review.status === "timed_out" || review.status === "aborted"
  return (
    <Badge
      variant="outline"
      className={cn("shrink-0 gap-1.5 rounded-full text-xs", refused && "border-destructive/50 text-destructive")}
      data-codex-review={review.status}
    >
      <Icon className={cn("size-3.5", review.status === "in_progress" && "animate-pulse")} aria-hidden />
      {t(`session.codex.review.status.${review.status}`)}
    </Badge>
  )
}

/** The review's risk (Codex's word when this client has no name for it) and its reasoning. */
function ReviewLine({ review }: { review: CodexReview }) {
  const { t } = useTranslation()
  const risk = riskLevels.find((r) => r === review.riskLevel)
  const riskText = risk ? t(`session.codex.review.risk.${risk}`) : review.riskLevel
  if (!riskText && !review.rationale) return null
  return (
    <div className="flex flex-col gap-1 text-xs text-muted-foreground" data-codex-review-line>
      {riskText && <p data-codex-review-risk>{riskText}</p>}
      {review.rationale && (
        <div className="flex flex-col gap-0.5" data-codex-review-rationale>
          <p className="font-medium">{t("session.codex.review.rationale")}</p>
          <p className="break-words whitespace-pre-wrap">{review.rationale}</p>
        </div>
      )}
    </div>
  )
}

const actionKeys = {
  command: "session.codex.review.command",
  execve: "session.codex.review.command",
  writeStdin: "session.codex.review.command",
  applyPatch: "session.codex.review.applyPatch",
  networkAccess: "session.codex.review.networkAccess",
  mcpToolCall: "session.codex.review.mcpToolCall",
  requestPermissions: "session.codex.review.requestPermissions",
} as const

/**
 * An auto-review whose item isn't in the view: one row with how it
 * stands and what it looked at, its risk and reasoning below. A review of
 * an item that is shown is on the item's card instead.
 */
export function CodexReviewNote({ event, agent }: { event: CodexReviewEvent; agent: AgentKind }) {
  const { t } = useTranslation()
  const { review } = event
  // Only an action of a known type has a text (see `readCodexReview`).
  const key = actionKeys[review.actionType as keyof typeof actionKeys]
  const what = key && review.action ? t(key, { action: review.action }) : t("session.codex.review.noAction", { agent: agentName(agent) })
  return (
    <div className="flex flex-col gap-1.5 rounded-md border px-3 py-2" data-codex-review-note={review.status}>
      <p className="flex min-w-0 flex-wrap items-center gap-2 text-xs">
        <ReviewBadge review={review} />
        <span className="min-w-0 font-mono break-all">{what}</span>
      </p>
      <ReviewLine review={review} />
    </div>
  )
}
