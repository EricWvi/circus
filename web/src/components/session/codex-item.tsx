import { GlobeIcon, ListChecksIcon, RotateCwIcon } from "lucide-react"
import { useTranslation } from "react-i18next"

import { CodeBlock } from "@/components/ai-elements/code-block"
import { MessageResponse } from "@/components/ai-elements/message"
import { Tool, ToolContent, ToolHeader, ToolOutput, type ToolState } from "@/components/ai-elements/tool"
import { useFrameValue } from "@/hooks/use-frame-value"
import { diffStat, fileChangeDiff } from "@/lib/session-events/codex"
import type { CodexFileChange, CodexItem, CodexItemEvent, CodexItemStatus, CodexRetryEvent } from "@/lib/types"
import { cn } from "@/lib/utils"

import { EventItem } from "./event-list"
import { TOOL_CALL_ATTRIBUTE, toolCallTrigger } from "./tool-anchors"
import { Section } from "./tool-call"
import { codexItemTitle } from "./tool-labels"

// The Codex renderer: the session view of a Codex session shows its events
// through `CodexEventItem`, which draws Codex's own items (commands, file
// changes, MCP calls, web searches, plans, items it has no card for, and
// the errors Codex retries) and leaves everything else, which Codex
// sessions share with Claude Code's (text, reasoning, turn boundaries,
// notes), to `EventItem`.

type EventItemProps = Parameters<typeof EventItem>[0]

/** A view event of a Codex session, with the props any event gets. */
export function CodexEventItem(props: EventItemProps) {
  const { event } = props
  if (event.kind === "codex_item") {
    return <CodexItemCard event={event} open={props.open} onOpenChange={props.onOpenChange} onPreview={props.onPreview} />
  }
  if (event.kind === "codex_retry") return <CodexRetryRow event={event} />
  return <EventItem {...props} />
}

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
 * cards (open as `open` says); web searches a line, a plan its Markdown,
 * and an item type this client has no card for a closed card with its
 * JSON.
 */
export function CodexItemCard({
  event,
  open,
  onOpenChange,
  onPreview,
  collapsible = true,
}: {
  event: CodexItemEvent
  open?: boolean
  onOpenChange?: (open: boolean) => void
  onPreview?: () => void
  /** False: always open, its header no toggle (the one call of a tool group). */
  collapsible?: boolean
}) {
  const { t } = useTranslation()
  const { item } = event
  if (item.type === "webSearch") return <WebSearchRow item={item} />
  if (item.type === "plan") return <PlanBlock text={item.text} />
  const preview = (part: string, title: string) => ({
    id: `${event.id}:${part}`,
    title,
    onOpen: onPreview,
    focusFallback: () => toolCallTrigger(event.id),
  })
  const note = event.status === "declined" || event.status === "interrupted" ? statusNotes[event.status] : undefined
  const title = codexItemTitle(item, t)
  let body
  switch (item.type) {
    case "commandExecution":
      body = <CommandBody item={item} streaming={event.streaming === true} preview={preview} />
      break
    case "fileChange":
      body = <FileChangeBody changes={item.changes} failed={event.status === "failed"} />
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
        state={headerState(event)}
        title={title}
        className="whitespace-pre"
      />
      <ToolContent className="space-y-3 border-t p-3">
        {note && <p className="text-xs text-muted-foreground">{t(note)}</p>}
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
 * its output, capped like the Bash card's and enlarged on request. Its
 * output streams in before the command itself is known: only its tail, as
 * plain text redrawn at most once a frame; the durable item's whole output
 * is highlighted once it arrives.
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
  const output = useFrameValue(item.output, streaming)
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
      {output !== "" && (
        <Section label={t("session.tool.output")}>
          {item.outputCut && (
            <p className="text-xs text-muted-foreground" data-codex-output-cut>
              {t("session.codex.command.outputCut")}
            </p>
          )}
          <CodeBlock
            code={output}
            language="log"
            capHeight
            plain={streaming}
            followTail={streaming}
            scrollLabel={t("session.tool.output")}
            preview={preview("output", t("session.tool.output"))}
          />
        </Section>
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
function FileChangeBody({ changes, failed }: { changes: readonly CodexFileChange[]; failed: boolean }) {
  const { t } = useTranslation()
  return (
    <>
      {failed && <p className="text-xs text-destructive">{t("session.codex.fileChange.failed")}</p>}
      <ul className="flex flex-col gap-3">
        {changes.map((change, i) => {
          const diff = fileChangeDiff(change)
          const { added, removed } = diffStat(change)
          return (
            <li key={i} className="flex min-w-0 flex-col gap-1.5" data-codex-file={change.kind}>
              <p className="flex min-w-0 flex-wrap items-center gap-x-2 gap-y-1 text-xs">
                <span className="border px-1 text-muted-foreground">{t(kindKeys[change.kind])}</span>
                <span className="min-w-0 font-mono break-all">{change.path}</span>
                {change.movePath && (
                  <span className="min-w-0 text-muted-foreground break-all">
                    {t("session.codex.fileChange.movedTo", { path: change.movePath })}
                  </span>
                )}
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
export function CodexRetryRow({ event }: { event: CodexRetryEvent }) {
  const { t } = useTranslation()
  return (
    <p className="flex items-start gap-1.5 text-xs text-muted-foreground" data-codex-retry>
      <RotateCwIcon className="mt-px size-3 shrink-0" aria-hidden />
      <span className="min-w-0 break-words whitespace-pre-wrap">
        {event.message ? t("session.codex.retrying", { message: event.message }) : t("session.codex.retryingNoMessage")}
      </span>
    </p>
  )
}
