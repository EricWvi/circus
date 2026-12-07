// The rendering rules for decision and issue bodies, apart from the
// components (see `components/ledger/ledger-markdown.tsx`): what the
// sanitizer keeps, which links may be links, and the rehype plugins that
// find references.

import { defaultRehypePlugins } from "streamdown"

import { tokenizeIssueRefs, withIssueRefs, type IssueRefToken, type TextContext } from "./issue-refs"
import { charAt, charBefore, tokenizeDecisionRefs, type RefToken } from "./ledger-refs"

/** The tag the references become in the rendered tree. */
export const DECISION_REF_TAG = "decision-ref"
/** The tag issue references ("#12") become. */
export const ISSUE_REF_TAG = "issue-ref"
/** The tag images become: a link to the image, never the image itself. */
export const IMAGE_LINK_TAG = "ledger-image"

// The few hast shapes the plugin touches.
interface HastText {
  type: "text"
  value: string
}
interface HastElement {
  type: "element"
  tagName: string
  properties: Record<string, unknown>
  children: HastNode[]
}
type HastNode = HastText | HastElement | { type: "root" | "comment" | "doctype" | "raw"; children?: HastNode[] }

/** Elements whose text is never searched for references. */
const LITERAL = new Set(["code", "pre", "a", "kbd", "samp"])

/**
 * Elements that flow within a line of text; any other element starts and
 * ends a block, across which text doesn't touch.
 */
const INLINE = new Set([
  "a", "abbr", "b", "bdi", "bdo", "cite", "code", "data", "del", "dfn", "em", "i", "ins", "kbd", "mark", "q", "s",
  "samp", "small", "span", "strong", "sub", "sup", "time", "u", "var",
])

/**
 * The rendered neighbours of every text node of a tree: the character just
 * before it and just after it within its block, wherever they come from
 * (emphasis, code, raw HTML), so "*C*#7" reads like "C#7".
 */
function textContexts(tree: HastNode): Map<HastText, TextContext> {
  const order: Array<HastText | null> = []
  const visit = (node: HastNode) => {
    if (!("children" in node) || !node.children) return
    for (const child of node.children) {
      if (child.type === "text") order.push(child)
      else if (child.type === "element") {
        const block = !INLINE.has(child.tagName)
        if (block) order.push(null)
        visit(child)
        if (block) order.push(null)
      }
    }
  }
  visit(tree)
  const contexts = new Map<HastText, TextContext>()
  let before: string | undefined
  for (const node of order) {
    if (node === null) before = undefined
    else if (node.value !== "") {
      contexts.set(node, { before })
      before = charBefore(node.value, node.value.length)
    }
  }
  let after: string | undefined
  for (const node of [...order].reverse()) {
    if (node === null) after = undefined
    else if (node.value !== "") {
      contexts.get(node)!.after = after
      after = charAt(node.value, 0)
    }
  }
  return contexts
}

/** A text node, or the element a reference becomes. */
function refNode(token: RefToken | IssueRefToken): HastNode {
  if (token.kind === "text") return { type: "text", value: token.text }
  if (token.kind === "issue") {
    return {
      type: "element",
      tagName: ISSUE_REF_TAG,
      properties: { dataNumber: String(token.number) },
      children: [{ type: "text", value: token.text }],
    }
  }
  return {
    type: "element",
    tagName: DECISION_REF_TAG,
    properties: { dataNumber: String(token.number), dataProject: token.project ?? "" },
    children: [{ type: "text", value: token.text }],
  }
}

/**
 * A rehype plugin, run after sanitizing: turns references in text into
 * `decision-ref` and `issue-ref` elements, except inside code and links,
 * and images into `ledger-image` elements (plain alt text inside a link).
 * A reference is found by the text as rendered around it (see
 * `textContexts`).
 */
export function rehypeLedger({ projectNames }: { projectNames: readonly string[] }) {
  return (tree: HastNode) => {
    const contexts = textContexts(tree)
    const walk = (node: HastNode, literal: boolean, inLink: boolean) => {
      if (!("children" in node) || !node.children) return
      const out: HastNode[] = []
      for (const child of node.children) {
        if (child.type === "text" && !literal) {
          const decisions = tokenizeDecisionRefs(child.value, projectNames)
          for (const token of withIssueRefs(child.value, decisions, contexts.get(child))) out.push(refNode(token))
          continue
        }
        if (child.type === "element" && child.tagName === "img") {
          const alt = typeof child.properties.alt === "string" ? child.properties.alt : ""
          const src = typeof child.properties.src === "string" ? child.properties.src : ""
          out.push(
            inLink
              ? { type: "text", value: alt }
              : { type: "element", tagName: IMAGE_LINK_TAG, properties: { dataSrc: src, dataAlt: alt }, children: [] },
          )
          continue
        }
        if (child.type === "element") {
          walk(child, literal || LITERAL.has(child.tagName), inLink || child.tagName === "a")
        }
        out.push(child)
      }
      node.children = out
    }
    walk(tree, false, false)
  }
}

/**
 * A rehype plugin for messages, run after sanitizing: turns "#12" in text
 * into `issue-ref` elements, except inside code and links, as decision
 * bodies do.
 */
export function rehypeIssueRefs() {
  return (tree: HastNode) => {
    const contexts = textContexts(tree)
    const walk = (node: HastNode, literal: boolean) => {
      if (!("children" in node) || !node.children) return
      const out: HastNode[] = []
      for (const child of node.children) {
        if (child.type === "text" && !literal) {
          for (const token of tokenizeIssueRefs(child.value, contexts.get(child))) out.push(refNode(token))
          continue
        }
        if (child.type === "element") walk(child, literal || LITERAL.has(child.tagName))
        out.push(child)
      }
      node.children = out
    }
    walk(tree, false)
  }
}

const [sanitizePlugin, streamdownSchema] = defaultRehypePlugins.sanitize as [
  unknown,
  { protocols?: Record<string, string[]> } & Record<string, unknown>,
]

/** rehype-sanitize, as Streamdown bundles it. */
export const sanitize = sanitizePlugin

/** Streamdown's sanitizing schema, with links and images narrowed to what the ledger allows. */
export const sanitizeSchema = {
  ...streamdownSchema,
  protocols: { ...streamdownSchema.protocols, href: ["http", "https", "mailto"], src: ["http", "https"] },
}

/**
 * The rehype plugins a body is rendered with, in order: the sanitizer,
 * then references and images. Without rehype-raw among them, Streamdown
 * shows raw HTML as text.
 */
export function ledgerRehypePlugins(projectNames: readonly string[]): Array<[unknown, unknown]> {
  return [
    [sanitize, sanitizeSchema],
    [rehypeLedger, { projectNames }],
  ]
}

/**
 * Whether an href is a footnote's link within the same body
 * ("#user-content-fn-1", "#user-content-fnref-1"), as remark-rehype makes
 * them.
 */
export const isFootnoteHref = (href: unknown): href is string =>
  typeof href === "string" && /^#user-content-[A-Za-z0-9_-]+$/.test(href)

/**
 * The URL if it may be a link here: absolute http, https or mailto. Null
 * for anything else, relative links included (they point into files that
 * aren't part of the ledger).
 */
export function safeHref(href: unknown): string | null {
  if (typeof href !== "string" || href === "") return null
  try {
    const url = new URL(href)
    return ["http:", "https:", "mailto:"].includes(url.protocol) ? href : null
  } catch {
    return null
  }
}

