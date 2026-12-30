// Reads the Codex events a Codex session's worker publishes: the items of
// app-server's item/completed (KIND_CODEX_ITEM), the live deltas of items
// still streaming (KIND_CODEX_DELTA), app-server's error notifications
// (KIND_CODEX_ERROR) and its approval auto-reviews (KIND_CODEX_REVIEW).
// Pure parsers; `transcript.ts` turns what they read into view events.
// Only the fields the view shows are read, and anything missing or of
// another type reads as empty.


import type {
  CodexFileChange,
  CodexItem,
  CodexItemEvent,
  CodexItemStatus,
  CodexReview,
  CodexReviewStatus,
  SessionEvent,
  ToolCallEvent,
} from "../types"

type Json = Record<string, unknown>

const isObject = (v: unknown): v is Json => typeof v === "object" && v !== null && !Array.isArray(v)
const str = (v: unknown): string => (typeof v === "string" ? v : "")
const num = (v: unknown): number | null => (typeof v === "number" && Number.isFinite(v) ? v : null)
const strings = (v: unknown): string[] => (Array.isArray(v) ? v.filter((s): s is string => typeof s === "string") : [])

/**
 * How much of a command's output is kept while it streams: its last 64 Ki
 * characters, as a background task's output is a tail. The durable item
 * brings the whole output.
 */
export const CODEX_OUTPUT_TAIL = 64 * 1024

/**
 * The output so far with `delta` appended, cut to its last
 * `CODEX_OUTPUT_TAIL` characters (starting at a whole line when one starts
 * near the cut), and whether anything was cut.
 */
export function appendOutputTail(output: string, delta: string): { output: string; cut: boolean } {
  const all = output + delta
  if (all.length <= CODEX_OUTPUT_TAIL) return { output: all, cut: false }
  let tail = all.slice(-CODEX_OUTPUT_TAIL)
  const newline = tail.indexOf("\n")
  if (newline >= 0 && newline < 4096) tail = tail.slice(newline + 1)
  return { output: tail, cut: true }
}

/** The view event id of a Codex item, the same for its deltas and its durable item. */
export const codexEventId = (itemId: string) => `codex:${itemId}`

/** What a durable Codex item becomes in the view. */
export type CodexItemView =
  /** An agentMessage: Markdown; `commentary` is prose between tools, not an answer. */
  | { kind: "text"; itemId: string; text: string; commentary: boolean }
  /** A reasoning item: its summary, else its raw content. */
  | { kind: "reasoning"; itemId: string; text: string }
  /** A contextCompaction item: the thread's context was compacted. */
  | { kind: "compaction"; itemId: string }
  /** Any other item: a card. */
  | { kind: "item"; itemId: string; item: CodexItem; status: CodexItemStatus }

const statuses: Record<string, CodexItemStatus> = {
  inProgress: "in_progress",
  completed: "completed",
  failed: "failed",
  declined: "declined",
}

/** An item's status; one this client doesn't know reads as completed (the item did complete). */
const statusOf = (v: unknown): CodexItemStatus => statuses[str(v)] ?? "completed"

/** Joins the parts of a reasoning summary or content, one paragraph each. */
export const joinParts = (parts: readonly string[]) =>
  parts
    .map((p) => p.trim())
    .filter(Boolean)
    .join("\n\n")

function fileChanges(v: unknown): CodexFileChange[] {
  if (!Array.isArray(v)) return []
  return v.filter(isObject).map((c) => {
    const kind = isObject(c.kind) ? c.kind : {}
    const type = str(kind.type)
    return {
      path: str(c.path),
      kind: type === "add" || type === "delete" ? type : "update",
      movePath: str(kind.move_path),
      diff: str(c.diff),
    }
  })
}

/** An MCP result's text: its text content blocks, else its structured content (as JSON), else its content as JSON. */
function mcpResult(v: unknown): string | null {
  if (!isObject(v)) return null
  const content = Array.isArray(v.content) ? v.content : []
  const texts = content.filter(isObject).filter((b) => b.type === "text").map((b) => str(b.text))
  if (texts.length > 0 && texts.length === content.length) return texts.join("\n")
  if (v.structuredContent !== undefined && v.structuredContent !== null) return JSON.stringify(v.structuredContent, null, 2)
  return content.length > 0 ? JSON.stringify(content, null, 2) : ""
}

function webSearchAction(v: unknown): Extract<CodexItem, { type: "webSearch" }>["action"] {
  if (!isObject(v)) return null
  switch (v.type) {
    case "search":
      return { type: "search", queries: strings(v.queries) }
    case "openPage":
      return { type: "openPage", url: str(v.url) }
    case "findInPage":
      return { type: "findInPage", url: str(v.url), pattern: str(v.pattern) }
    default:
      return null
  }
}

/** A durable Codex item's view; null for one without an id (nothing can name it). */
export function readCodexItem(p: Json): CodexItemView | null {
  const itemId = str(p.id)
  if (itemId === "") return null
  const type = str(p.type)
  switch (type) {
    case "agentMessage":
      return { kind: "text", itemId, text: str(p.text), commentary: p.phase === "commentary" }
    case "reasoning": {
      const summary = joinParts(strings(p.summary))
      return { kind: "reasoning", itemId, text: summary || joinParts(strings(p.content)) }
    }
    case "contextCompaction":
      return { kind: "compaction", itemId }
    case "commandExecution":
      return {
        kind: "item",
        itemId,
        status: statusOf(p.status),
        item: {
          type: "commandExecution",
          command: str(p.command),
          cwd: str(p.cwd),
          output: str(p.aggregatedOutput),
          exitCode: num(p.exitCode),
          durationMs: num(p.durationMs),
        },
      }
    case "fileChange":
      return { kind: "item", itemId, status: statusOf(p.status), item: { type: "fileChange", changes: fileChanges(p.changes) } }
    case "mcpToolCall": {
      const error = isObject(p.error) ? str(p.error.message) : null
      return {
        kind: "item",
        itemId,
        status: statusOf(p.status),
        item: {
          type: "mcpToolCall",
          server: str(p.server),
          tool: str(p.tool),
          arguments: p.arguments ?? null,
          result: mcpResult(p.result),
          error,
          durationMs: num(p.durationMs),
        },
      }
    }
    case "webSearch":
      return {
        kind: "item",
        itemId,
        status: "completed",
        item: { type: "webSearch", query: str(p.query), action: webSearchAction(p.action) },
      }
    case "plan":
      return { kind: "item", itemId, status: "completed", item: { type: "plan", text: str(p.text) } }
    default:
      return {
        kind: "item",
        itemId,
        status: "completed",
        item: { type: "unknown", itemType: type, json: JSON.stringify(p, null, 2) },
      }
  }
}

/** A live delta of a Codex item still streaming. */
export type CodexDelta =
  | { kind: "text"; itemId: string; delta: string }
  | { kind: "summary" | "content"; itemId: string; delta: string; index: number }
  | { kind: "output"; itemId: string; delta: string }

/** A KIND_CODEX_DELTA payload (`{method, params}`); null for a method this client doesn't follow. */
export function readCodexDelta(p: Json): CodexDelta | null {
  const params = isObject(p.params) ? p.params : {}
  const itemId = str(params.itemId)
  const delta = str(params.delta)
  if (itemId === "") return null
  switch (p.method) {
    case "item/agentMessage/delta":
      return { kind: "text", itemId, delta }
    case "item/reasoning/summaryTextDelta":
      return { kind: "summary", itemId, delta, index: num(params.summaryIndex) ?? 0 }
    case "item/reasoning/textDelta":
      return { kind: "content", itemId, delta, index: num(params.contentIndex) ?? 0 }
    case "item/commandExecution/outputDelta":
      return { kind: "output", itemId, delta }
    default:
      return null
  }
}

/**
 * The codes of the causes in Codex's error info (`codexErrorInfo`) that
 * the user can do something about, as a turn's error names them.
 */
const codexErrorCodes: Record<string, string> = {
  usageLimitExceeded: "usage_limit",
  apiKeySpendLimitExceeded: "spend_limit",
  projectSpendLimitExceeded: "spend_limit",
  organizationSpendLimitExceeded: "spend_limit",
  gatewaySpendLimitExceeded: "spend_limit",
  sessionBudgetExceeded: "spend_limit",
  rateLimitExceeded: "rate_limit",
  serverOverloaded: "overloaded",
  contextWindowExceeded: "context_window",
  unauthorized: "unauthorized",
  modelNotFound: "model_not_found",
}

/** The code of Codex's error info: a variant's name, or an object's one key; "" for any other. */
function codexErrorCode(info: unknown): string {
  let variant = typeof info === "string" ? info : ""
  if (isObject(info)) {
    const keys = Object.keys(info)
    if (keys.length === 1) variant = keys[0]!
  }
  return Object.hasOwn(codexErrorCodes, variant) ? codexErrorCodes[variant]! : ""
}

/**
 * An app-server error notification: its message, the code of its cause
 * (see `codexErrorCodes`; "" when the user can do nothing about it), and
 * whether Codex retries the request.
 */
export function readCodexError(p: Json): { message: string; code: string; willRetry: boolean; turnId: string } {
  const error = isObject(p.error) ? p.error : {}
  const details = str(error.additionalDetails).trim()
  const message = str(error.message).trim()
  return {
    message: details && !message.includes(details) ? `${message}\n${details}`.trim() : message,
    code: codexErrorCode(error.codexErrorInfo),
    willRetry: p.willRetry === true,
    turnId: str(p.turnId),
  }
}

/**
 * Whether a RESULT is the one a Codex worker writes: circus's own JSON
 * (result, is_error, errors, ...), without the SDK result's `type` and
 * `subtype`.
 */
export const isCodexResult = (p: Json) => p.type === undefined && p.subtype === undefined && "is_error" in p

/**
 * One file change as a unified diff. Codex gives an update's hunks (with
 * or without the file headers) and an added or deleted file's contents.
 */
export function fileChangeDiff(change: CodexFileChange): string {
  const { diff, kind } = change
  if (kind === "update") return diff
  if (diff === "") return ""
  const lines = diff.split("\n")
  if (diff.endsWith("\n")) lines.pop()
  const sign = kind === "add" ? "+" : "-"
  const range = `1,${lines.length}`
  const header = kind === "add" ? `@@ -0,0 +${range} @@` : `@@ -${range} +0,0 @@`
  return [header, ...lines.map((l) => sign + l)].join("\n")
}

/**
 * The line of the file after the change where it first changes (1-based):
 * an added file's first line; an update's first added or removed line, by
 * its first hunk's start in the new file and the lines of context before
 * it. None for a deleted file, nor for an update without a hunk.
 */
export function firstChangedLine(change: CodexFileChange): number | undefined {
  if (change.kind === "delete" || change.diff === "") return undefined
  if (change.kind === "add") return 1
  const lines = change.diff.split("\n")
  const at = lines.findIndex((line) => line.startsWith("@@"))
  const header = at < 0 ? null : /^@@ -\d+(?:,\d+)? \+(\d+)(?:,\d+)? @@/.exec(lines[at]!)
  if (!header) return undefined
  let line = Number(header[1])
  for (const text of lines.slice(at + 1)) {
    if (text.startsWith("@@")) break
    if (text.startsWith("+") || text.startsWith("-")) return Math.max(1, line)
    if (text.startsWith(" ") || text === "") line++
  }
  return Math.max(1, Number(header[1]))
}

/** How many lines a change adds and removes, from its diff. */
export function diffStat(change: CodexFileChange): { added: number; removed: number } {
  let added = 0
  let removed = 0
  for (const line of fileChangeDiff(change).split("\n")) {
    if (line.startsWith("+++") || line.startsWith("---")) continue
    if (line.startsWith("+")) added++
    else if (line.startsWith("-")) removed++
  }
  return { added, removed }
}

/**
 * Whether the session view keeps a Codex item's open state, as for a tool
 * card: commands, file changes and MCP calls. The others are a line, a
 * plan shown whole, or a card closed until opened.
 */
export const codexCardOpens = (event: SessionEvent) =>
  event.kind === "codex_item" &&
  (event.item.type === "commandExecution" || event.item.type === "fileChange" || event.item.type === "mcpToolCall")

const reviewStatuses: Record<string, CodexReviewStatus> = {
  inProgress: "in_progress",
  approved: "approved",
  denied: "denied",
  timedOut: "timed_out",
  aborted: "aborted",
}

/** What an auto-review's action covers, in Codex's words. */
function reviewAction(action: Json): string {
  switch (action.type) {
    case "command":
      return str(action.command)
    case "execve": {
      const argv = strings(action.argv)
      return argv.length > 0 ? argv.join(" ") : str(action.program)
    }
    case "writeStdin":
      return str(action.stdin)
    case "applyPatch":
      return strings(action.files).join("\n")
    case "networkAccess": {
      const host = str(action.host)
      return str(action.target) || (host && num(action.port) !== null ? `${host}:${num(action.port)}` : host)
    }
    case "mcpToolCall": {
      const tool = str(action.toolTitle) || str(action.toolName)
      return [str(action.server), tool].filter(Boolean).join(" · ")
    }
    case "requestPermissions":
      return str(action.reason)
    default:
      return ""
  }
}

/**
 * A KIND_CODEX_REVIEW payload (`{method, params}` of
 * item/autoApprovalReview/started or …/completed): the review and the item
 * it targets (empty for none, such as a network review); null without a
 * review id or for another method.
 */
export function readCodexReview(p: Json): { targetItemId: string; review: CodexReview } | null {
  if (p.method !== "item/autoApprovalReview/started" && p.method !== "item/autoApprovalReview/completed") return null
  const params = isObject(p.params) ? p.params : {}
  const reviewId = str(params.reviewId)
  if (reviewId === "") return null
  const review = isObject(params.review) ? params.review : {}
  const action = isObject(params.action) ? params.action : {}
  return {
    targetItemId: str(params.targetItemId),
    review: {
      reviewId,
      status: reviewStatuses[str(review.status)] ?? "unknown",
      rationale: str(review.rationale).trim(),
      riskLevel: str(review.riskLevel),
      action: reviewAction(action),
      actionType: str(action.type),
    },
  }
}

/** The MCP server of circus's own tools, as Codex names it. */
export const CIRCUS_MCP_SERVER = "circus"

/** The prefix of an MCP tool's name in a Claude Code session, which circus's tool cards key on. */
const CIRCUS_TOOL_PREFIX = "mcp__circus__"

const circusStatuses: Record<CodexItemStatus, ToolCallEvent["status"]> = {
  in_progress: "running",
  completed: "completed",
  failed: "error",
  declined: "denied",
  interrupted: "interrupted",
}

/**
 * A Codex call of one of circus's own MCP tools as the tool call a Claude
 * Code session records for it (`mcp__circus__<tool>`, its arguments as the
 * input, the result's text as the output), so it shows on the same card;
 * null for any other item.
 */
export function circusToolCall(event: CodexItemEvent): ToolCallEvent | null {
  const { item } = event
  if (item.type !== "mcpToolCall" || item.server !== CIRCUS_MCP_SERVER) return null
  const status = event.streaming ? "running" : item.error !== null ? "error" : circusStatuses[event.status]
  return {
    kind: "tool_call",
    id: event.id,
    at: event.at,
    tool: CIRCUS_TOOL_PREFIX + item.tool,
    input: isObject(item.arguments) ? item.arguments : {},
    status,
    ...(status === "completed" && item.result !== null ? { output: item.result } : {}),
    ...(status === "error" ? { error: item.error ?? item.result ?? "" } : {}),
    ...(status === "interrupted" ? { interruption: "cut_off" as const } : {}),
  }
}

/** A view event as the tool call circus's tool cards read: a tool call, or a Codex call of a circus tool. */
export const circusOrToolCall = (event: SessionEvent): ToolCallEvent | null =>
  event.kind === "tool_call" ? event : event.kind === "codex_item" ? circusToolCall(event) : null

