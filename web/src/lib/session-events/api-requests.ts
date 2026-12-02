// The API requests behind Claude's reply, for developer mode: which request
// each piece of the reply came from, what the request reported about the
// prompt cache, and where in the conversation that is shown. Pure.

import type { ApiRequest, CacheUsage, SessionEvent } from "../types"
import type { ConversationRow } from "./tool-groups"

type Json = Record<string, unknown>

const isObject = (v: unknown): v is Json => typeof v === "object" && v !== null && !Array.isArray(v)
const str = (v: unknown): string => (typeof v === "string" ? v : "")
/** A token count: a whole number, at least 0; null for anything else. */
const count = (v: unknown): number | null => (typeof v === "number" && Number.isSafeInteger(v) && v >= 0 ? v : null)

/**
 * What the API reported about a request's input. The split of cache writes
 * by lifetime (`cache_creation`) is newer than their sum
 * (`cache_creation_input_tokens`), which stands in when the split is
 * missing. Null without usage, and for usage without any input (the CLI's
 * own messages, a fake CLI): there was no request to speak of.
 */
export function cacheUsageOf(usage: unknown): CacheUsage | null {
  if (!isObject(usage)) return null
  const read = count(usage.cache_read_input_tokens) ?? 0
  const uncached = count(usage.input_tokens) ?? 0
  const split = isObject(usage.cache_creation) ? usage.cache_creation : null
  const write5m = split ? count(split.ephemeral_5m_input_tokens) : null
  const write1h = split ? count(split.ephemeral_1h_input_tokens) : null
  const hasSplit = write5m !== null && write1h !== null
  const write = hasSplit ? write5m + write1h : (count(usage.cache_creation_input_tokens) ?? 0)
  if (read + write + uncached === 0) return null
  return { read, write, write5m: hasSplit ? write5m : null, write1h: hasSplit ? write1h : null, uncached }
}

/**
 * The API request of an assistant message (`p`, its SDK envelope), known
 * by its message id: one API request is one response, and every message
 * the SDK splits a response into carries its id, live and from history
 * alike (the envelope's request id is optional and may be missing on some
 * of them). Undefined for a message without an id, for one the CLI wrote
 * itself (`syntheticModel`), which no request made, and for one without
 * usage: there is nothing to show of it.
 */
export function apiRequestOf(p: Json, syntheticModel: string): ApiRequest | undefined {
  const message = isObject(p.message) ? p.message : {}
  const model = str(message.model)
  if (model === syntheticModel) return undefined
  const usage = cacheUsageOf(message.usage)
  const id = str(message.id)
  if (!id || !usage) return undefined
  return { id, model, usage }
}

/**
 * The hit ratio, the share of all input (read, both writes, uncached) read
 * from the cache, in percent and rounded down to a tenth: 100.0 only when all
 * of the input was read from the cache, never while some was written or
 * uncached. Null without input.
 */
export function hitPercent(usage: CacheUsage): number | null {
  const total = totalInput(usage)
  // Whole tenths of a percent from integers, so no float error moves the floor.
  return total > 0 ? Math.floor((usage.read * 1000) / total) / 10 : null
}

/** The input in all: read, written and uncached. */
export function totalInput(usage: CacheUsage): number {
  return usage.read + usage.write + usage.uncached
}

/** A model name, short: `claude-opus-5-5` reads `opus-5-5`, without a date suffix. */
export function shortModel(model: string): string {
  return model.replace(/^claude-/, "").replace(/-\d{8}$/, "")
}

/** A token count, compact: 950, 2.1k, 391k, 1.2M. */
export function compactTokens(tokens: number): string {
  const n = Math.max(0, Math.round(tokens))
  if (n < 1000) return String(n)
  // 9,950 and up would read 10.0k.
  if (n < 9_950) return `${(n / 1000).toFixed(1)}k`
  // 999,500 and up would read 1000k.
  if (n < 999_500) return `${Math.round(n / 1000)}k`
  return `${(n / 1_000_000).toFixed(1)}M`
}

/** One request's line: what it reported, after the row that holds the last thing it produced. */
export interface RequestLine {
  /** The request's id. */
  id: string
  /** The model that answered. */
  model: string
  usage: CacheUsage
}

/**
 * The request of a view event that the conversation shows as content of
 * the request: its text (narration aside) or a tool call (a card, a
 * question, a call in a group). `fallback`: anything else it produced
 * (thinking, a narration summary), where its line goes only when it
 * produced nothing else.
 */
function requestOf(event: SessionEvent): { request: ApiRequest; fallback: boolean } | null {
  switch (event.kind) {
    case "assistant_text":
      if (!event.request || event.text === "") return null
      return { request: event.request, fallback: event.narration === true }
    case "tool_call":
    case "question":
      return event.request ? { request: event.request, fallback: false } : null
    case "reasoning":
      return event.request ? { request: event.request, fallback: true } : null
    default:
      return null
  }
}

const rowEvents = (row: ConversationRow): readonly SessionEvent[] =>
  row.kind === "tool_group" ? row.items : [row.event]

/**
 * Where each request's line goes: row index → the lines to show right after
 * that row, in the order the requests began. A request's line follows the
 * row with the last content it produced (its last text, or the tool group
 * or card of its last tool call), so a tool group that holds the calls of
 * several requests is followed by each of their lines. Its usage is the
 * latest any of its messages reported (all of them report the same input);
 * a request without usage has none (`apiRequestOf`) and gets no line.
 */
export function requestLines(rows: readonly ConversationRow[]): Map<number, RequestLine[]> {
  const requests = new Map<string, { model: string; usage: CacheUsage; row: number; fallbackRow: number }>()
  rows.forEach((row, index) => {
    for (const event of rowEvents(row)) {
      const of = requestOf(event)
      if (!of) continue
      const { request, fallback } = of
      const known = requests.get(request.id) ?? { model: request.model, usage: request.usage, row: -1, fallbackRow: -1 }
      if (request.model) known.model = request.model
      known.usage = request.usage
      if (fallback) known.fallbackRow = index
      else known.row = index
      requests.set(request.id, known)
    }
  })
  const lines = new Map<number, RequestLine[]>()
  for (const [id, { model, usage, row, fallbackRow }] of requests) {
    const at = row >= 0 ? row : fallbackRow
    const list = lines.get(at) ?? []
    list.push({ id, model, usage })
    lines.set(at, list)
  }
  return lines
}
