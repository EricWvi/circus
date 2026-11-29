import type { ReactNode } from "react"
import { useTranslation } from "react-i18next"
import type { BundledLanguage } from "shiki"

import { CodeBlock } from "@/components/ai-elements/code-block"
import {
  Tool,
  ToolContent,
  ToolHeader,
  ToolInput,
  ToolOutput,
} from "@/components/ai-elements/tool"
import { shownOutput, taskOf, type BgTask } from "@/lib/session-events/bgtasks"
import { NO_RESULT_TOOL_ERROR } from "@/lib/settle"
import type { ToolCallEvent } from "@/lib/types"
import { cn } from "@/lib/utils"

import { BgTaskBadge, StopTaskButton, TruncatedNote } from "./bgtask"
import { useBgTasks } from "./bgtask-context"
import { NoteDisclosure } from "./note-disclosure"
import { TOOL_CALL_ATTRIBUTE, toolCallTrigger } from "./tool-anchors"
import { toolCallPartState } from "./tool-state"

const languageByExtension: Record<string, BundledLanguage> = {
  go: "go",
  json: "json",
  ts: "typescript",
  tsx: "tsx",
  js: "javascript",
  md: "markdown",
  sh: "bash",
  yaml: "yaml",
  yml: "yaml",
}

function languageFor(path: string): BundledLanguage {
  const ext = path.split(".").pop() ?? ""
  return languageByExtension[ext] ?? "log"
}

/** Strip `cat -n` style line-number prefixes, as returned by the Read tool. */
function stripLineNumbers(text: string): string {
  const lines = text.split("\n")
  // "N\tline"; a final empty line is the number alone, as the Read tool writes it.
  const numbered = /^\s*\d+(?:\t|$)/
  if (!lines.every((l) => numbered.test(l))) return text
  return lines.map((l) => l.replace(numbered, "")).join("\n")
}

function toDiff(oldText: string, newText: string): string {
  const minus = oldText.split("\n").map((l) => `-${l}`)
  const plus = newText.split("\n").map((l) => `+${l}`)
  return [...minus, ...plus].join("\n")
}

const str = (v: unknown): string => (typeof v === "string" ? v : "")

function summary(event: ToolCallEvent): string {
  const { tool, input } = event
  switch (tool) {
    case "Bash":
      // The model's short summary when it wrote one; the body shows the command.
      return str(input.description).trim() || str(input.command)
    case "Read":
    case "Edit":
    case "Write":
      return str(input.file_path)
    default:
      return ""
  }
}

function Section({ label, action, children }: { label: string; action?: ReactNode; children: ReactNode }) {
  const heading = <h4 className="text-xs font-medium tracking-wide text-muted-foreground uppercase">{label}</h4>
  return (
    <div className="space-y-2">
      {action ? (
        <div className="flex min-h-6 items-center justify-between gap-2">
          {heading}
          {action}
        </div>
      ) : (
        heading
      )}
      {children}
    </div>
  )
}

function Body({ event, task, onPreview }: { event: ToolCallEvent; task?: BgTask; onPreview?: () => void }) {
  const { t } = useTranslation()
  const { tool, input, output, error } = event
  // A block that doesn't fit can be enlarged; `part` tells the card's blocks apart.
  const preview = (part: string, title: string) => ({
    id: `${event.id}:${part}`,
    title,
    onOpen: onPreview,
    // The card closed meanwhile (its turn ended): its toggle, or its group's.
    focusFallback: () => toolCallTrigger(event.id),
  })

  const errorBlock = error ? (
    <ToolOutput output={undefined} errorText={error} className="[&>div]:p-3" />
  ) : null

  switch (tool) {
    case "Bash":
      if (task) {
        // The task's output takes the result's place, growing while it runs;
        // the result Claude got at once ("Command running in background…")
        // stays behind a note.
        const text = task.output ? shownOutput(task.output.text) : ""
        let shown: ReactNode
        if (text !== "") {
          shown = (
            <CodeBlock
              code={text}
              language="log"
              capHeight
              followTail={task.status === "running"}
              scrollLabel={t("session.tool.output")}
              preview={preview("output", t("session.tool.output"))}
            />
          )
        } else {
          shown = (
            <p className="text-xs text-muted-foreground" data-bgtask-no-output>
              {task.status === "running" ? t("session.bgtask.waitingForOutput") : t("session.bgtask.noOutput")}
            </p>
          )
        }
        return (
          <>
            <Section label={t("session.tool.command")}>
              <CodeBlock
                code={str(input.command)}
                language="bash"
                preview={preview("command", t("session.tool.command"))}
              />
            </Section>
            <Section label={t("session.tool.output")} action={<StopTaskButton task={task} />}>
              {/* The conversation is a live region: output that changes every
                  couple of seconds isn't read out; the end's line says how it ended. */}
              <div aria-live="off" className="space-y-2" data-bgtask-output>
                {shown}
                {task.status === "running" && task.output?.stale && (
                  <p className="text-xs text-muted-foreground" data-bgtask-stale>
                    {t("session.bgtask.stale")}
                  </p>
                )}
                <TruncatedNote task={task} />
              </div>
            </Section>
            {task.status === "lost" && <p className="text-xs text-muted-foreground">{t("session.bgtask.lost")}</p>}
            {task.withSession && (
              <p className="text-xs text-muted-foreground">
                {task.withSession === "released"
                  ? t("session.bgtask.withSessionReleased")
                  : t("session.bgtask.withSessionStopped")}
              </p>
            )}
            {errorBlock}
            {event.output && (
              <NoteDisclosure label={t("session.bgtask.toldClaude")} text={event.output} />
            )}
          </>
        )
      }
      return (
        <>
          <Section label={t("session.tool.command")}>
            <CodeBlock
              code={str(input.command)}
              language="bash"
              preview={preview("command", t("session.tool.command"))}
            />
          </Section>
          {output !== undefined && (
            <Section label={t("session.tool.output")}>
              <CodeBlock
                code={output}
                language="log"
                capHeight
                scrollLabel={t("session.tool.output")}
                preview={preview("output", t("session.tool.output"))}
              />
            </Section>
          )}
          {errorBlock}
        </>
      )
    case "Read":
      return (
        <>
          {output !== undefined && (
            <CodeBlock
              code={stripLineNumbers(output)}
              language={languageFor(str(input.file_path))}
              showLineNumbers
              capHeight
              scrollLabel={str(input.file_path)}
              preview={preview("output", str(input.file_path) || t("session.tool.result"))}
            />
          )}
          {errorBlock}
        </>
      )
    case "Edit":
      return (
        <>
          <CodeBlock code={toDiff(str(input.old_string), str(input.new_string))} language="diff" />
          {errorBlock}
        </>
      )
    default:
      return (
        <>
          <ToolInput input={input} />
          <ToolOutput output={output} errorText={error} preview={preview("output", t("session.tool.result"))} />
        </>
      )
  }
}

const interruptionKeys = {
  stopped_by_user: "session.tool.stoppedByUser",
  cut_off: "session.tool.cutOff",
} as const satisfies Record<NonNullable<ToolCallEvent["interruption"]>, string>

const decisionKeys = {
  approved: "session.tool.approvedRetried",
  denied: "session.tool.deniedByYou",
  expired: "session.tool.approvalExpired",
} as const

/**
 * A tool call's card. Open by default, or as `open` says (with
 * `onOpenChange`); a card that isn't `collapsible` is always open.
 * `onPreview` is called when the reader enlarges one of its blocks.
 */
export function ToolCall({
  event,
  open,
  onOpenChange,
  collapsible = true,
  onPreview,
}: {
  event: ToolCallEvent
  open?: boolean
  onOpenChange?: (open: boolean) => void
  collapsible?: boolean
  onPreview?: () => void
}) {
  const { t } = useTranslation()
  const bgtasks = useBgTasks()
  const target = summary(event)
  const decision = event.approval?.decision
  const interruption = event.status === "interrupted" ? (event.interruption ?? "cut_off") : undefined
  // A Bash call that started a background task shows the task.
  const task = bgtasks && event.tool === "Bash" ? taskOf(bgtasks.tasks, event) : undefined
  const highlighted = bgtasks?.highlighted === event.id

  return (
    <Tool
      className={cn(
        "mb-0 transition-shadow duration-500",
        highlighted &&
          "ring-2 ring-ring ring-offset-2 ring-offset-background forced-colors:outline-2 forced-colors:outline-offset-2 forced-colors:outline-[Highlight] forced-colors:outline-solid",
      )}
      defaultOpen
      {...(collapsible ? { open, onOpenChange } : { open: true })}
      {...{ [TOOL_CALL_ATTRIBUTE]: event.id }}
      {...(highlighted ? { "data-highlighted": "" } : {})}
      {...(task ? { "data-bgtask": task.taskId } : {})}
    >
      <ToolHeader
        collapsible={collapsible}
        type="dynamic-tool"
        toolName={event.tool}
        state={toolCallPartState(event)}
        title={target ? `${event.tool}  ${target}` : event.tool}
        className="whitespace-pre"
        badge={task && <BgTaskBadge task={task} />}
      />
      <ToolContent className="space-y-3 border-t p-3">
        {decision && <p className="text-xs text-muted-foreground">{t(decisionKeys[decision])}</p>}
        {interruption && <p className="text-xs text-muted-foreground">{t(interruptionKeys[interruption])}</p>}
        <Body
          event={
            // The client's own note for a call whose result never came; any
            // other error text comes from the agent and is shown as it is.
            event.error === NO_RESULT_TOOL_ERROR ? { ...event, error: t("session.tool.noResult") } : event
          }
          task={task}
          onPreview={onPreview}
        />
        {interruption === "stopped_by_user" && event.agentText && (
          <NoteDisclosure label={t("session.tool.toldClaude")} text={event.agentText} />
        )}
      </ToolContent>
    </Tool>
  )
}
