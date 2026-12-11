import { ChevronDownIcon, WrenchIcon } from "lucide-react"
import { useTranslation } from "react-i18next"

import { Badge } from "@/components/ui/badge"
import { Collapsible, CollapsibleContent, CollapsibleTrigger } from "@/components/ui/collapsible"
import { taskOf } from "@/lib/session-events/bgtasks"
import type { ToolGroupItem } from "@/lib/session-events/tool-groups"
import { cn } from "@/lib/utils"

import { LiveDot } from "./bgtask"
import { useBgTasks } from "./bgtask-context"
import { isCodexApproval } from "@/lib/session-events/codex"

import { CodexApprovalResolved } from "./codex-approval"
import { CodexItemCard, ReviewBadge } from "./codex-item"
import { ThinkingBlock } from "./thinking-block"
import { TOOL_GROUP_ITEMS_ATTRIBUTE } from "./tool-anchors"
import { ToolCall } from "./tool-call"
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
  items,
  toolCalls,
  open,
  onOpenChange,
  itemOpen,
  onItemOpenChange,
  codex = false,
}: {
  id: string
  items: readonly ToolGroupItem[]
  toolCalls: number
  open: boolean
  onOpenChange: (open: boolean) => void
  /** Whether an item of the group is open. */
  itemOpen: (item: ToolGroupItem) => boolean
  onItemOpenChange: (item: ToolGroupItem, open: boolean) => void
  /** A Codex session's: its approvals show as Codex's. */
  codex?: boolean
}) {
  const { t } = useTranslation()
  const bgtasks = useBgTasks()
  const single = toolCalls === 1
  const call = single ? items.find((item) => item.kind !== "reasoning") : undefined
  const label = call ? singleCallLabel(call, t, codex) : null
  const review = !open && call?.kind === "codex_item" ? call.review : undefined
  const running =
    bgtasks !== null &&
    items.some((item) => item.kind === "tool_call" && taskOf(bgtasks.tasks, item)?.status === "running")
  return (
    <Collapsible
      open={open}
      onOpenChange={onOpenChange}
      className="not-prose"
      data-tool-group={id}
      {...{ [TOOL_GROUP_ITEMS_ATTRIBUTE]: items.map((item) => item.id).join(" ") }}
    >
      <CollapsibleTrigger className="flex w-full items-center gap-2 text-sm text-muted-foreground transition-colors hover:text-foreground">
        <WrenchIcon className="size-4 shrink-0" aria-hidden />
        {label ? (
          <span
            className="min-w-0 overflow-hidden text-ellipsis whitespace-pre"
            title={label.full}
            data-tool-group-label="single"
          >
            {label.text}
          </span>
        ) : (
          <span>{t("session.tool.group", { count: toolCalls })}</span>
        )}
        {review && <ReviewBadge review={review} />}
        {running && (
          <Badge variant="secondary" className="gap-1.5 rounded-full text-xs" data-bgtask-running>
            <LiveDot />
            {t("session.bgtask.groupBadge")}
          </Badge>
        )}
        <ChevronDownIcon
          className={cn("size-4 shrink-0 transition-transform", open ? "rotate-180" : "rotate-0")}
          aria-hidden
        />
      </CollapsibleTrigger>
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
              <CodexItemCard key={item.id} event={item} collapsible={false} />
            ) : (
              <CodexItemCard
                key={item.id}
                event={item}
                open={itemOpen(item)}
                onOpenChange={(next) => onItemOpenChange(item, next)}
              />
            )
          ) : codex && isCodexApproval(item) ? (
            single ? (
              <CodexApprovalResolved key={item.id} event={item} collapsible={false} />
            ) : (
              <CodexApprovalResolved
                key={item.id}
                event={item}
                open={itemOpen(item)}
                onOpenChange={(next) => onItemOpenChange(item, next)}
              />
            )
          ) : single ? (
            <ToolCall key={item.id} event={item} collapsible={false} />
          ) : (
            <ToolCall
              key={item.id}
              event={item}
              open={itemOpen(item)}
              onOpenChange={(next) => onItemOpenChange(item, next)}
            />
          ),
        )}
      </CollapsibleContent>
    </Collapsible>
  )
}
