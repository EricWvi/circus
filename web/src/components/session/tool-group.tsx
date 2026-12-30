import { ChevronDownIcon, WrenchIcon } from "lucide-react"
import { useId } from "react"
import { useTranslation } from "react-i18next"

import type { AgentKind } from "@/api/types"
import { Badge } from "@/components/ui/badge"
import { Collapsible, CollapsibleContent, CollapsibleTrigger } from "@/components/ui/collapsible"
import { taskOf } from "@/lib/session-events/bgtasks"
import type { ToolGroupItem } from "@/lib/session-events/tool-groups"
import { cn } from "@/lib/utils"

import { LiveDot } from "./bgtask"
import { useBgTasks } from "./bgtask-context"

import { CodexItemCard, ReviewBadge } from "./codex-item"
import { ThinkingBlock } from "./thinking-block"
import { TOOL_GROUP_ITEMS_ATTRIBUTE } from "./tool-anchors"
import { ToolCall } from "./tool-call"
import { useFileTitle } from "./tool-file-title"
import { singleCallLabel } from "./tool-labels"

/**
 * The tool calls of a turn that ended, between two pieces of its text, with
 * the thinking among them: one quiet row with their count (a single call
 * names what it did instead), like a thinking block's, that opens to them.
 * With several calls they show as closed cards; a single call shows its
 * whole card, which doesn't close on its own.
 * A group with a call whose background task still runs says so, and the
 * closed row of a single Codex call an auto-review looked at shows how
 * that review stands, as its card's header does.
 */
export function ToolGroup({
  id,
  agent,
  items,
  toolCalls,
  open,
  onOpenChange,
  itemOpen,
  onItemOpenChange,
}: {
  id: string
  /** The agent that runs the session: the sentences about it name it. */
  agent: AgentKind
  items: readonly ToolGroupItem[]
  toolCalls: number
  open: boolean
  onOpenChange: (open: boolean) => void
  /** Whether an item of the group is open. */
  itemOpen: (item: ToolGroupItem) => boolean
  onItemOpenChange: (item: ToolGroupItem, open: boolean) => void
}) {
  const { t } = useTranslation()
  const bgtasks = useBgTasks()
  const single = toolCalls === 1
  const call = single ? items.find((item) => item.kind !== "reasoning") : undefined
  const label = call ? singleCallLabel(call, t) : null
  const review = !open && call?.kind === "codex_item" ? call.review : undefined
  const running =
    bgtasks !== null &&
    items.some((item) => item.kind === "tool_call" && taskOf(bgtasks.tasks, item)?.status === "running")
  // A single call's file opens in the tab panel from its name in the row.
  const richLabel = useFileTitle(label?.text ?? "", label?.file?.name ?? "", label?.file?.path ?? "", label?.file?.line)
  const rowClass = "flex w-full items-center gap-2 text-sm text-muted-foreground transition-colors hover:text-foreground"
  const labelId = useId()
  const badgesId = useId()
  const row = (
    <>
      <WrenchIcon className="size-4 shrink-0" aria-hidden />
      {label ? (
        <span
          className={cn("min-w-0 text-ellipsis whitespace-pre", richLabel ? "overflow-clip [overflow-clip-margin:4px]" : "overflow-hidden")}
          title={label.full}
          data-tool-group-label="single"
        >
          {richLabel ?? label.text}
        </span>
      ) : (
        <span>{t("session.tool.group", { count: toolCalls })}</span>
      )}
      <span id={badgesId} className="contents">
        {review && <ReviewBadge review={review} />}
        {running && (
          <Badge variant="secondary" className="gap-1.5 rounded-full text-xs" data-bgtask-running>
            <LiveDot />
            {t("session.bgtask.groupBadge")}
          </Badge>
        )}
      </span>
      <ChevronDownIcon
        className={cn("size-4 shrink-0 transition-transform", open ? "rotate-180" : "rotate-0")}
        aria-hidden
      />
    </>
  )
  return (
    <Collapsible
      open={open}
      onOpenChange={onOpenChange}
      className="not-prose"
      data-tool-group={id}
      {...{ [TOOL_GROUP_ITEMS_ATTRIBUTE]: items.map((item) => item.id).join(" ") }}
    >
      {richLabel && label ? (
        // The file's name is pressable: the toggle lies under the row,
        // beside what it shows rather than around it, named by the row's
        // text and badges as its own content names it otherwise. The whole
        // path is the tooltip wherever the row is pointed at.
        <div className={cn("relative", rowClass)} title={label.full} data-tool-header>
          <CollapsibleTrigger className="absolute inset-0" aria-labelledby={`${labelId} ${badgesId}`} />
          <span id={labelId} hidden>
            {label.text}
          </span>
          <span className="pointer-events-none contents">{row}</span>
        </div>
      ) : (
        <CollapsibleTrigger className={rowClass}>{row}</CollapsibleTrigger>
      )}
      <CollapsibleContent className="mt-3 ml-2 flex flex-col gap-3 border-l pl-4">
        {items.map((item) =>
          item.kind === "reasoning" ? (
            <ThinkingBlock
              key={item.id}
              event={item}
              open={itemOpen(item)}
              onOpenChange={(next) => onItemOpenChange(item, next)}
            />
          ) : item.kind === "codex_item" ? (
            single ? (
              <CodexItemCard key={item.id} event={item} agent={agent} collapsible={false} />
            ) : (
              <CodexItemCard
                key={item.id}
                event={item}
                agent={agent}
                open={itemOpen(item)}
                onOpenChange={(next) => onItemOpenChange(item, next)}
              />
            )
          ) : single ? (
            <ToolCall key={item.id} event={item} agent={agent} collapsible={false} />
          ) : (
            <ToolCall
              key={item.id}
              event={item}
              agent={agent}
              open={itemOpen(item)}
              onOpenChange={(next) => onItemOpenChange(item, next)}
            />
          ),
        )}
      </CollapsibleContent>
    </Collapsible>
  )
}
