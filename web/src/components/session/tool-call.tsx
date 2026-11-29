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
import { NO_RESULT_TOOL_ERROR } from "@/lib/settle"
import type { ToolCallEvent } from "@/lib/types"

import { NoteDisclosure } from "./note-disclosure"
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

function Section({ label, children }: { label: string; children: ReactNode }) {
  return (
    <div className="space-y-2">
      <h4 className="text-xs font-medium tracking-wide text-muted-foreground uppercase">{label}</h4>
      {children}
    </div>
  )
}

function Body({ event }: { event: ToolCallEvent }) {
  const { t } = useTranslation()
  const { tool, input, output, error } = event

  const errorBlock = error ? (
    <ToolOutput output={undefined} errorText={error} className="[&>div]:p-3" />
  ) : null

  switch (tool) {
    case "Bash":
      return (
        <>
          <Section label={t("session.tool.command")}>
            <CodeBlock code={str(input.command)} language="bash" />
          </Section>
          {output !== undefined && (
            <Section label={t("session.tool.output")}>
              <CodeBlock code={output} language="log" capHeight scrollLabel={t("session.tool.output")} />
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
          <ToolOutput output={output} errorText={error} />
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

export function ToolCall({ event }: { event: ToolCallEvent }) {
  const { t } = useTranslation()
  const target = summary(event)
  const decision = event.approval?.decision
  const interruption = event.status === "interrupted" ? (event.interruption ?? "cut_off") : undefined

  return (
    <Tool className="mb-0" defaultOpen={false}>
      <ToolHeader
        type="dynamic-tool"
        toolName={event.tool}
        state={toolCallPartState(event)}
        title={target ? `${event.tool}  ${target}` : event.tool}
        className="whitespace-pre"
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
        />
        {interruption === "stopped_by_user" && event.agentText && (
          <NoteDisclosure label={t("session.tool.toldClaude")} text={event.agentText} />
        )}
      </ToolContent>
    </Tool>
  )
}
