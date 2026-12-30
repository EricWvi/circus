import { BanIcon, CircleHelpIcon, HourglassIcon, SendIcon } from "lucide-react"
import { useTranslation } from "react-i18next"

import { CodeBlock } from "@/components/ai-elements/code-block"
import { fileLanguage } from "@/components/code/languages"
import { MessageResponse } from "@/components/ai-elements/message"
import { useEffortName, useModelNames } from "@/hooks/use-models"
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
import { OUTPUT_PATHS } from "@/lib/text-path-links"
import { agentToolOf } from "@/lib/agent-sessions"
import { speedLabel } from "@/lib/agent-speed"
import { isKnownEffort } from "@/lib/models"
import { peerSendOutcome, splitTeamResult, type PeerSendOutcome } from "@/lib/peer-sessions"
import type { AgentKind } from "@/api/types"
import { agentName, agentProductName } from "@/lib/agent-name"
import type { ToolCallEvent, ToolImage } from "@/lib/types"
import { cn } from "@/lib/utils"

import { BgTaskBadge, StopTaskButton } from "./bgtask"
import { useBgTasks } from "./bgtask-context"
import { CommandOutput } from "./command-output"
import { NoteDisclosure } from "./note-disclosure"
import { TOOL_CALL_ATTRIBUTE, toolCallTrigger } from "./tool-anchors"
import { SessionName } from "./agent-note"
import { PeerMarkdown } from "./peer-note"
import { useFileTitle } from "./tool-file-title"
import { agentToolLabel, agentToolTarget, fileToolLine, fileToolPath, toolCallSummary } from "./tool-labels"
import { Section } from "./tool-section"
import { toToolPartState } from "./tool-state"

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

function Body({
  event,
  agent,
  recorded,
  task,
  onPreview,
}: {
  event: ToolCallEvent
  agent: AgentKind
  /** The call as recorded, before the client's own wording of its error. */
  recorded: ToolCallEvent
  task?: BgTask
  onPreview?: () => void
}) {
  const { t } = useTranslation()
  const { tool, input, output, error } = event
  // A Bash call's output while it runs, until its result comes.
  const live = output === undefined && event.liveOutput?.text ? event.liveOutput : undefined
  // Without the newline it ends with, as the result will be.
  const commandOutput = output ?? live?.text.replace(/\n$/, "")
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
  // Any tool may return images (the read of an image attachment does);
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
                  language="text"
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
              <p className="text-xs text-muted-foreground">{t("session.bgtask.withSessionReleased", { product: agentProductName(agent) })}</p>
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
          {/* What the command writes while it runs, until its result takes its place. */}
          {commandOutput !== undefined && (
            <CommandOutput
              output={commandOutput}
              live={live !== undefined}
              cutNote={live?.truncated ? t("session.tool.outputEnd") : undefined}
              preview={preview("output", t("session.tool.output"))}
            />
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
              language={fileLanguage(str(input.file_path))}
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
      if (agentToolOf(tool) !== null) return <AgentToolBody event={event} recorded={recorded} preview={preview} />
      return (
        <>
          <ToolInput input={input} />
          <ToolOutput output={output} errorText={error} preview={preview("output", t("session.tool.result"))} />
          {images}
        </>
      )
  }
}

type PreviewOf = (
  part: string,
  title: string,
) => { id: string; title: string; onOpen?: () => void; focusFallback: () => HTMLElement | null }

/**
 * A call of the main session's agent tools: the agent it names (linked to
 * its page), the prompt or message it sent as Markdown, the model,
 * effort and speed it chose, then the result Claude got; a session_read's
 * turn as plain text. A team call lists the main
 * sessions, a session_send call says what became of the message.
 */
function AgentToolBody({ event, recorded, preview }: { event: ToolCallEvent; recorded: ToolCallEvent; preview: PreviewOf }) {
  const tool = agentToolOf(event.tool)
  if (tool === "team") return <TeamToolBody event={event} preview={preview} />
  if (tool === "session_send") return <PeerSendBody event={event} recorded={recorded} preview={preview} />
  return <AgentCallBody event={event} preview={preview} />
}

function AgentCallBody({ event, preview }: { event: ToolCallEvent; preview: PreviewOf }) {
  const { t } = useTranslation()
  const nameOf = useModelNames()
  const effortName = useEffortName()
  const { input, output, error } = event
  const name = agentToolTarget(event)
  const tool = agentToolOf(event.tool)
  const create = tool === "agent_create"
  // The input's field names aren't settled: either of each.
  const text = (create ? [input.prompt, input.message, input.text] : [input.text, input.message])
    .map((v) => str(v).trim())
    .find(Boolean) ?? ""
  const model = str(input.model)
  // An effort or speed this client has no name for shows as it is; standard, as the trigger, not at all.
  const effort = str(input.effort)
  const speed = str(input.speed)
  const choice = [
    model && nameOf(model).name,
    isKnownEffort(effort) ? effortName(effort) : effort,
    speed !== "standard" && speedLabel(t, speed),
  ]
    .filter(Boolean)
    .join(" · ")
  return (
    <>
      {name && (
        <p className="flex min-w-0 items-center gap-2 text-sm">
          <span className="text-xs font-medium tracking-wide text-muted-foreground uppercase">
            {t(tool === "session_read" ? "session.tool.agent.session" : "session.tool.agent.agent")}
          </span>
          <SessionName name={name} className="min-w-0 truncate" />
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
      {tool === "session_read" && output && error === undefined ? (
        // A turn as text (a Claude or a Codex one), not JSON: shown as it is.
        <Section label={t("session.tool.result")}>
          <CodeBlock
            code={output}
            language="text"
            plain
            capHeight
            scrollLabel={t("session.tool.result")}
            preview={preview("output", t("session.tool.result"))}
            data-session-read-result
          />
        </Section>
      ) : (
        <ToolOutput output={output} errorText={error} preview={preview("output", t("session.tool.result"))} />
      )}
    </>
  )
}

/** The message's text in a session_send call's input (`message`, else `text`). */
const peerMessageOf = (input: Record<string, unknown>) =>
  [input.message, input.text].map((v) => str(v).trim()).find(Boolean) ?? ""

const outcomeIcons: Record<PeerSendOutcome["kind"], typeof SendIcon> = {
  running_turn: SendIcon,
  starts_turn: SendIcon,
  sent: SendIcon,
  held: HourglassIcon,
  refused: BanIcon,
  delivery_unknown: CircleHelpIcon,
}

/** What became of a session_send message, in words. */
function PeerSendOutcomeLine({ outcome }: { outcome: PeerSendOutcome }) {
  const { t } = useTranslation()
  const Icon = outcomeIcons[outcome.kind]
  const text =
    outcome.kind === "held" ? t(`session.tool.peerSend.held.${outcome.reason}`) : t(`session.tool.peerSend.${outcome.kind}`)
  return (
    <p
      className={cn(
        "flex items-start gap-1.5 text-sm",
        outcome.kind === "refused" ? "text-destructive" : "text-muted-foreground",
      )}
      data-peer-send={outcome.kind}
      {...(outcome.kind === "held" ? { "data-peer-hold": outcome.reason } : {})}
    >
      <Icon className="mt-[3px] size-3.5 shrink-0" aria-hidden />
      <span className="min-w-0">{text}</span>
    </p>
  )
}

/**
 * A session_send call: the main session it went to (linked to its page),
 * what became of the message (it would join the running turn, would start
 * a turn, was held and why, refused, or maybe delivered when the wait
 * ended first), the message as Markdown, then the result Claude got.
 */
function PeerSendBody({ event, recorded, preview }: { event: ToolCallEvent; recorded: ToolCallEvent; preview: PreviewOf }) {
  const { t } = useTranslation()
  const name = agentToolTarget(event)
  const text = peerMessageOf(event.input)
  const outcome = peerSendOutcome(recorded)
  return (
    <>
      {name && (
        <p className="flex min-w-0 items-center gap-2 text-sm">
          <span className="text-xs font-medium tracking-wide text-muted-foreground uppercase">{t("session.tool.peerSend.to")}</span>
          <SessionName name={name} className="min-w-0 truncate" />
        </p>
      )}
      {outcome && <PeerSendOutcomeLine outcome={outcome} />}
      {text && (
        <Section label={t("session.tool.agent.message")}>
          <div className="max-h-80 overflow-y-auto border-l-2 pl-3 text-sm break-words">
            <PeerMarkdown>{text}</PeerMarkdown>
          </div>
        </Section>
      )}
      <ToolOutput output={event.output} errorText={event.error} preview={preview("output", t("session.tool.result"))} />
    </>
  )
}

/**
 * A team call: the worker's Markdown as it is, one block per main session,
 * with each block's `### NAME` heading linking to that session and this
 * session's marked. A result without such headings is just Markdown.
 */
function TeamToolBody({ event, preview }: { event: ToolCallEvent; preview: PreviewOf }) {
  const { t } = useTranslation()
  if (event.output === undefined || event.error !== undefined) {
    return <ToolOutput output={event.output} errorText={event.error} preview={preview("output", t("session.tool.result"))} />
  }
  const parts = splitTeamResult(event.output)
  return (
    <>
      {event.input.include_archived === true && (
        <p className="text-xs text-muted-foreground">{t("session.tool.team.withArchived")}</p>
      )}
      <section
        className="flex max-h-128 min-w-0 flex-col gap-1 overflow-y-auto text-sm break-words"
        aria-label={t("session.tool.team.list")}
        data-team-list
      >
        {parts.map((part, i) =>
          part.kind === "session" ? (
            <h4
              key={i}
              className={cn("flex min-w-0 flex-wrap items-center gap-2 font-medium", i > 0 && "mt-2")}
              data-team-entry={part.name}
            >
              <SessionName name={part.name} className="min-w-0 [overflow-wrap:anywhere]" />
              {part.caller && (
                <span className="shrink-0 border px-1 text-xs font-normal text-muted-foreground" data-team-caller>
                  {t("session.tool.team.caller")}
                </span>
              )}
            </h4>
          ) : (
            // The worker writes one fact per line: keep its line breaks in
            // paragraphs. Tool cards are outside the prose styles: lists get
            // their bullets back here.
            <div
              key={i}
              className="min-w-0 text-muted-foreground [&_p]:whitespace-pre-line [&_ul]:my-1 [&_ul]:list-disc [&_ul]:pl-5 [&_ol]:my-1 [&_ol]:list-decimal [&_ol]:pl-5 [&_li]:my-0 [&_li]:py-0"
              data-team-text
            >
              <PeerMarkdown>{part.text}</PeerMarkdown>
            </div>
          ),
        )}
      </section>
    </>
  )
}

const interruptionKeys = {
  stopped_by_user: "session.tool.stoppedByUser",
  cut_off: "session.tool.cutOff",
} as const satisfies Record<NonNullable<ToolCallEvent["interruption"]>, string>

/** The cards whose command, output and results have paths that open on ⌘/Ctrl+click. */
const TEXT_PATH_TOOLS: ReadonlySet<string> = new Set(["Bash", "Grep", "Glob"])

/**
 * A tool call's card. Open by default, or as `open` says (with
 * `onOpenChange`); a card that isn't `collapsible` is always open.
 * `onPreview` is called when the reader enlarges one of its blocks.
 */
export function ToolCall({
  event,
  agent,
  open,
  onOpenChange,
  collapsible = true,
  onPreview,
}: {
  event: ToolCallEvent
  /** The agent that runs the session: the sentences about it name it. */
  agent: AgentKind
  open?: boolean
  onOpenChange?: (open: boolean) => void
  collapsible?: boolean
  onPreview?: () => void
}) {
  const { t } = useTranslation()
  const bgtasks = useBgTasks()
  const target = toolCallSummary(event)
  const agentLabel = agentToolLabel(event, t)
  const interruption = event.status === "interrupted" ? (event.interruption ?? "cut_off") : undefined
  // A Bash call that started a background task shows the task.
  const task = bgtasks && event.tool === "Bash" ? taskOf(bgtasks.tasks, event) : undefined
  const title = agentLabel ?? (target ? `${event.tool}  ${target}` : event.tool)
  // The file it names opens in the tab panel from its path in the title.
  const file = knownFromApproval(event) ? "" : fileToolPath(event)
  const richTitle = useFileTitle(title, file, file, fileToolLine(event))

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
        state={toToolPartState(event.status)}
        title={title}
        richTitle={richTitle ?? undefined}
        className="whitespace-pre"
        badge={task && <BgTaskBadge task={task} />}
      />
      <ToolContent className="space-y-3 border-t p-3" {...(TEXT_PATH_TOOLS.has(event.tool) ? { "data-text-paths": OUTPUT_PATHS } : {})}>
        {interruption && <p className="text-xs text-muted-foreground">{t(interruptionKeys[interruption])}</p>}
        <Body
          event={
            // The client's own note for a call whose result never came; any
            // other error text comes from the agent and is shown as it is.
            event.error === NO_RESULT_TOOL_ERROR ? { ...event, error: t("session.tool.noResult") } : event
          }
          agent={agent}
          recorded={event}
          task={task}
          onPreview={onPreview}
        />
        {interruption === "stopped_by_user" && event.agentText && (
          <NoteDisclosure label={t("session.tool.toldAgent", { agent: agentName(agent) })} text={event.agentText} />
        )}
      </ToolContent>
    </Tool>
  )
}
