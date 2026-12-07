// Finds references to issues in plain text, the way GitHub finds "#12": an
// issue of the project being shown. Code and links never reach this: the
// rehype plugins skip them (see `ledger-markdown.ts`, `message-markdown.ts`).

import { charAt, charBefore, continuesWord, startsName, type RefToken } from "./ledger-refs"
import { MAX_ISSUE_NUMBER } from "./tree"

/** A reference to an issue, at [start, end) of the text. */
export interface IssueRefSpan {
  start: number
  end: number
  number: number
}

export type IssueRefToken = { kind: "text"; text: string } | { kind: "issue"; text: string; number: number }

/**
 * What is rendered right around a piece of text, in the same block: the
 * character before its start and the one after its end ("C" for the "#7"
 * of "*C*#7"); undefined at a block's edge.
 */
export interface TextContext {
  before?: string
  after?: string
}

/**
 * Where text refers to issues. A reference is "#<n>" with n from 1 to the
 * highest issue number, written without leading zeros, not inside a word on
 * either side: what stands right before "#" must be the start, a space, an
 * opening mark or a CJK character, as before a project name in
 * "<name>#D12". So "&#12;", "C#7", "x#1", "/#3" and "##2" are not
 * references, nor is "#12a".
 */
export function issueRefSpans(text: string, context: TextContext = {}): IssueRefSpan[] {
  const spans: IssueRefSpan[] = []
  for (const match of text.matchAll(/#([0-9]+)/g)) {
    const start = match.index
    const digits = match[1]
    const end = start + match[0].length
    if (digits.startsWith("0") || digits.length > 16) continue
    const number = Number(digits)
    if (number > MAX_ISSUE_NUMBER) continue
    if (continuesWord(end === text.length ? context.after : charAt(text, end))) continue
    if (!startsName(start === 0 ? context.before : charBefore(text, start))) continue
    spans.push({ start, end, number })
  }
  return spans
}

/** Splits text into plain parts and issue references, keeping every character. */
export function tokenizeIssueRefs(text: string, context: TextContext = {}): IssueRefToken[] {
  return splitAt(text, 0, issueRefSpans(text, context))
}

/**
 * The parts of `text` (which starts at `offset` of a longer text) around
 * the spans that lie wholly inside it.
 */
function splitAt(text: string, offset: number, spans: readonly IssueRefSpan[]): IssueRefToken[] {
  const tokens: IssueRefToken[] = []
  let done = 0
  for (const span of spans) {
    const start = span.start - offset
    const end = span.end - offset
    if (start < done || end > text.length) continue
    if (start > done) tokens.push({ kind: "text", text: text.slice(done, start) })
    tokens.push({ kind: "issue", text: text.slice(start, end), number: span.number })
    done = end
  }
  if (done < text.length) tokens.push({ kind: "text", text: text.slice(done) })
  return tokens
}

/**
 * Decision references (already found in `text`) with issue references in
 * the text between them. A decision reference wins where both would claim
 * the same characters (a project named "team #2" in "team #2#D5").
 */
export function withIssueRefs(
  text: string,
  decisionTokens: readonly RefToken[],
  context: TextContext = {},
): Array<RefToken | IssueRefToken> {
  const spans = issueRefSpans(text, context)
  if (spans.length === 0) return [...decisionTokens]
  const out: Array<RefToken | IssueRefToken> = []
  let offset = 0
  for (const token of decisionTokens) {
    if (token.kind === "text") out.push(...splitAt(token.text, offset, spans))
    else out.push(token)
    offset += token.text.length
  }
  return out
}
