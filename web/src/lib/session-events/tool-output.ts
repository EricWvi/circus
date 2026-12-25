// The live output of Claude Code's foreground Bash commands (KIND_TOOL_OUTPUT,
// live only): what a command still running wrote so far, shown on its card
// until its tool result takes its place. Nothing of it is recorded.

/** What a running command wrote: the last at most 8 KiB of it, as text. */
export interface ToolLiveOutput {
  text: string
  /** How much it wrote in all, in bytes. */
  totalBytes: number
  /** `text` is only the end of what it wrote. */
  truncated: boolean
}

type Json = Record<string, unknown>

/** A byte count: a decimal string (a uint64 in JSON) or a number; null when it is neither. */
function byteCount(v: unknown): number | null {
  if (typeof v === "number") return Number.isSafeInteger(v) && v >= 0 ? v : null
  if (typeof v !== "string" || !/^\d+$/.test(v)) return null
  const n = Number(v)
  return Number.isSafeInteger(n) ? n : null
}

/**
 * A KIND_TOOL_OUTPUT payload: the call it is for and what it wrote; null
 * for a malformed one (no call id, no output text, a byte count that is
 * not one, a `truncated` that is not a boolean).
 */
export function readToolOutput(p: Json): { toolUseId: string; output: ToolLiveOutput } | null {
  const toolUseId = p.tool_use_id
  if (typeof toolUseId !== "string" || toolUseId === "" || typeof p.output !== "string") return null
  const totalBytes = p.total_bytes === undefined ? 0 : byteCount(p.total_bytes)
  if (totalBytes === null) return null
  if (p.truncated !== undefined && typeof p.truncated !== "boolean") return null
  return { toolUseId, output: { text: p.output, totalBytes, truncated: p.truncated === true } }
}

/** Whether two outputs show the same. */
export const sameToolOutput = (a: ToolLiveOutput | undefined, b: ToolLiveOutput) =>
  a !== undefined && a.text === b.text && a.truncated === b.truncated && a.totalBytes === b.totalBytes
