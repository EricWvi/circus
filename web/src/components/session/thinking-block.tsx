import { Reasoning, ReasoningContent, ReasoningTrigger } from "@/components/ai-elements/reasoning"
import type { ReasoningEvent } from "@/lib/types"

import { THINKING_ATTRIBUTE } from "./tool-anchors"

/** A thinking block, closed unless `open` says otherwise. */
export function ThinkingBlock({
  event,
  open,
  onOpenChange,
}: {
  event: ReasoningEvent
  open?: boolean
  onOpenChange?: (open: boolean) => void
}) {
  return (
    <Reasoning
      defaultOpen={false}
      open={open}
      onOpenChange={onOpenChange}
      isStreaming={event.streaming}
      duration={event.durationSeconds}
      className="mb-0"
      {...{ [THINKING_ATTRIBUTE]: event.id }}
    >
      <ReasoningTrigger />
      <ReasoningContent>{event.text}</ReasoningContent>
    </Reasoning>
  )
}
