import type { ReactNode } from "react"
import { useTranslation } from "react-i18next"
import type { BundledLanguage } from "shiki"

import { CodeBlock } from "@/components/ai-elements/code-block"
import { MessageResponse } from "@/components/ai-elements/message"
import { useModelProviders } from "@/api/hooks"
import { useModelNames } from "@/hooks/use-models"
import {
  Tool,
  ToolContent,
  ToolHeader,
  ToolInput,
  ToolOutput,
} from "@/components/ai-elements/tool"
import { taskOf, type BgTask } from "@/lib/session-events/bgtasks"
import { workingDirectoryChange } from "@/lib/session-events/tool-result"
import { NO_RESULT_TOOL_ERROR } from "@/lib/settle"
import { agentToolOf } from "@/lib/agent-sessions"
import type { ToolCallEvent, ToolImage } from "@/lib/types"

import { BgTaskBadge, StopTaskButton } from "./bgtask"
import { useBgTasks } from "./bgtask-context"
import { NoteDisclosure } from "./note-disclosure"
import { TOOL_CALL_ATTRIBUTE, toolCallTrigger } from "./tool-anchors"
import { AgentName } from "./agent-note"
import { agentToolLabel, agentToolTarget, toolCallSummary } from "./tool-labels"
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

/**
 * Claude Code's environment update after a command (the shell's new
 * working directory): a quiet line under the output, not part of it.
 */
function EnvironmentUpdate({ text }: { text?: string }) {
  const { t } = useTranslation()
  if (!text) return null
  const change = workingDirectoryChange(text)
  return (
    <p className="text-xs break-all whitespace-pre-wrap text-muted-foreground" data-environment-update>
      {change ? t("session.tool.workingDirectory", { path: change.path }) : text}
    </p>
  )
}

/**
 * The images a call got, each whole within the card; one the worker left
 * out of the session's events (too large) as a quiet line in its place.
 */
function ToolImages({ images, path }: { images?: readonly ToolImage[]; path: string }) {
  const { t } = useTranslation()
  if (!images?.length) return null
  const name = path.split(/[\\/]/).filter(Boolean).at(-1) ?? ""
  return (
    <div className="flex flex-wrap gap-2" data-tool-images>
      {images.map((image, i) =>
        "data" in image ? (
          <img
            key={i}
            src={`data:${image.mediaType};base64,${image.data}`}
            alt={name || t("session.tool.image")}
            title={path || undefined}
            className="max-h-80 max-w-full rounded-md border bg-muted/30 object-contain"
          />
        ) : (
          <p key={i} className="basis-full text-xs text-muted-foreground" data-image-omitted>
            {t("session.tool.imageOmitted")}
          </p>
        ),
      )}
    </div>
  )
}

/**
 * A call known only from its approval: its tool use never reached the
 * view (too large to keep), so its input is the approval's display alone.
 */
const knownFromApproval = (event: ToolCallEvent) =>
  event.approval !== undefined &&
  Object.keys(event.input).length === 1 &&
  typeof event.input.command === "string" &&
  event.input.command === event.approval.display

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
  // Any tool may return images (the Library's read of an image item does);
  // Read shows them in place of the file's text, the others after their output.
  const images = <ToolImages images={event.images} path={str(input.file_path)} />

  // Without its own input, a Read, Edit or Write card has nothing to show
  // of its own: the generic card shows what the approval asked.
  switch (tool !== "Bash" && knownFromApproval(event) ? "" : tool) {
    case "Bash":
      if (task) {
        // The output is the result Claude got at once ("Command running in
        // background…"); what the task writes shows in the header's list
        // and its end row.
        return (
          <>
            <Section label={t("session.tool.command")}>
              <CodeBlock
                code={str(input.command)}
                language="bash"
                preview={preview("command", t("session.tool.command"))}
              />
            </Section>
            {output !== undefined ? (
              <Section label={t("session.tool.output")} action={<StopTaskButton task={task} />}>
                <CodeBlock
                  code={output}
                  language="log"
                  capHeight
                  scrollLabel={t("session.tool.output")}
                  preview={preview("output", t("session.tool.output"))}
                />
              </Section>
            ) : (
              <div className="flex justify-end empty:hidden">
                <StopTaskButton task={task} />
              </div>
            )}
            {images}
            <EnvironmentUpdate text={event.environmentUpdate} />
            {task.status === "lost" && <p className="text-xs text-muted-foreground">{t("session.bgtask.lost")}</p>}
            {task.withSession && (
              <p className="text-xs text-muted-foreground">{t("session.bgtask.withSessionReleased")}</p>
            )}
            {errorBlock}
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
          {images}
          <EnvironmentUpdate text={event.environmentUpdate} />
          {errorBlock}
        </>
      )
    case "Read":
      return (
        <>
          {images}
          {output !== undefined && !(event.images?.length && output === "") && (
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
          {images}
          {errorBlock}
        </>
      )
    default:
      if (agentToolOf(tool) !== null) return <AgentToolBody event={event} preview={preview} />
      return (
        <>
          <ToolInput input={input} />
          <ToolOutput output={output} errorText={error} preview={preview("output", t("session.tool.result"))} />
          {images}
        </>
      )
  }
}

/**
 * A call of the main session's agent tools: the agent it names (linked to
 * its page), the prompt or message it sent as Markdown, the provider and
 * model it chose, then the result Claude got.
 */
function AgentToolBody({
  event,
  preview,
}: {
  event: ToolCallEvent
  preview: (part: string, title: string) => { id: string; title: string; onOpen?: () => void; focusFallback: () => HTMLElement | null }
}) {
  const { t } = useTranslation()
  const providers = useModelProviders().data
  const nameOf = useModelNames()
  const { input, output, error } = event
  const name = agentToolTarget(event)
  const create = agentToolOf(event.tool) === "agent_create"
  // The input's field names aren't settled: either of each.
  const text = (create ? [input.prompt, input.message, input.text] : [input.text, input.message])
    .map((v) => str(v).trim())
    .find(Boolean) ?? ""
  // A provider by its id (shown by its name, as the agent list does), or by its name.
  const providerId = str(input.provider_id)
  const provider = providerId ? (providers?.find((p) => p.providerId === providerId)?.name ?? providerId) : str(input.provider)
  const model = str(input.model)
  const choice = [provider, model && nameOf(model).name, str(input.effort)].filter(Boolean).join(" · ")
  return (
    <>
      {name && (
        <p className="flex min-w-0 items-center gap-2 text-sm">
          <span className="text-xs font-medium tracking-wide text-muted-foreground uppercase">{t("session.tool.agent.agent")}</span>
          <AgentName name={name} className="min-w-0 truncate" />
          {choice && <span className="min-w-0 truncate text-xs text-muted-foreground">{choice}</span>}
        </p>
      )}
      {text && (
        <Section label={t(create ? "session.tool.agent.prompt" : "session.tool.agent.message")}>
          <div className="max-h-80 overflow-y-auto border-l-2 pl-3 text-sm break-words">
            <MessageResponse>{text}</MessageResponse>
          </div>
        </Section>
      )}
      <ToolOutput output={output} errorText={error} preview={preview("output", t("session.tool.result"))} />
    </>
  )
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
  const target = toolCallSummary(event)
  const agentLabel = agentToolLabel(event, t)
  const decision = event.approval?.decision
  const interruption = event.status === "interrupted" ? (event.interruption ?? "cut_off") : undefined
  // A Bash call that started a background task shows the task.
  const task = bgtasks && event.tool === "Bash" ? taskOf(bgtasks.tasks, event) : undefined

  return (
    <Tool
      className="mb-0"
      defaultOpen
      {...(collapsible ? { open, onOpenChange } : { open: true })}
      {...{ [TOOL_CALL_ATTRIBUTE]: event.id }}
      {...(task ? { "data-bgtask": task.taskId } : {})}
    >
      <ToolHeader
        collapsible={collapsible}
        type="dynamic-tool"
        toolName={event.tool}
        state={toolCallPartState(event)}
        title={agentLabel ?? (target ? `${event.tool}  ${target}` : event.tool)}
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
