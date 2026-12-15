import type { ToolState } from "@/components/ai-elements/tool"
import type { ToolCallStatus } from "@/lib/types"

const toolPartState: Record<ToolCallStatus, ToolState> = {
  running: "input-available",
  completed: "output-available",
  error: "output-error",
  awaiting_approval: "approval-requested",
  denied: "output-denied",
  interrupted: "output-interrupted",
}

/** Map our tool status onto the AI Elements tool state vocabulary. */
export function toToolPartState(status: ToolCallStatus): ToolState {
  return toolPartState[status]
}
