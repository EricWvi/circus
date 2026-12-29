// Finding a tool card (or thinking block) in the page by its event id,
// wherever it is shown: flat while its turn runs, inside its group once the
// turn ended (which renders it anew), or folded away in a closed group; and
// where to keep the reader's place when that happens.

import { CODE_BLOCK_ATTRIBUTE } from "@/components/ai-elements/code-preview-context"

/** Marks a tool card's root with its event id. */
export const TOOL_CALL_ATTRIBUTE = "data-tool-call"

/** Marks a thinking block's root with its event id. */
export const THINKING_ATTRIBUTE = "data-thinking"

/** Marks a tool group's root with the event ids of its items, space separated. */
export const TOOL_GROUP_ITEMS_ATTRIBUTE = "data-tool-group-items"

/**
 * A card's or a group's own toggle: a child of its root, or of its title
 * row where the row has something pressable beside the toggle (a file's
 * name, `data-tool-header`).
 */
export const OWN_TRIGGER = ':scope > [data-slot="collapsible-trigger"], :scope > [data-tool-header] > [data-slot="collapsible-trigger"]'
const TRIGGER = OWN_TRIGGER

/** The card or group root whose own toggle `toggle` is, if it is one. */
function rootOfToggle(toggle: Element): Element | null {
  if (!toggle.matches('[data-slot="collapsible-trigger"]')) return null
  const parent = toggle.parentElement
  return parent?.hasAttribute("data-tool-header") ? parent.parentElement : parent
}

/** The card of a tool call, while it is shown. */
export function toolCardElement(id: string, root: ParentNode = document): HTMLElement | null {
  const card = root.querySelector<HTMLElement>(`[${TOOL_CALL_ATTRIBUTE}="${CSS.escape(id)}"]`)
  return card && card.getClientRects().length > 0 ? card : null
}

/** A tool card or thinking block, while it is shown. */
export function toolItemElement(id: string, root: ParentNode = document): HTMLElement | null {
  const key = CSS.escape(id)
  const item = root.querySelector<HTMLElement>(`[${TOOL_CALL_ATTRIBUTE}="${key}"], [${THINKING_ATTRIBUTE}="${key}"]`)
  return item && item.getClientRects().length > 0 ? item : null
}

/** The group a tool call (or thinking block) is in, once its turn ended. */
export function toolGroupElement(id: string, root: ParentNode = document): HTMLElement | null {
  return root.querySelector<HTMLElement>(`[${TOOL_GROUP_ITEMS_ATTRIBUTE}~="${CSS.escape(id)}"]`)
}

/** The toggle that shows a tool call: its card's own, or its group's when the card has none or is folded away. */
export function toolCallTrigger(id: string, root: ParentNode = document): HTMLElement | null {
  const own = toolCardElement(id, root)?.querySelector<HTMLElement>(TRIGGER)
  return own ?? toolGroupElement(id, root)?.querySelector<HTMLElement>(TRIGGER) ?? null
}

/** A place in the view: an element and its top relative to the view's top. */
export interface Place {
  element: Element
  top: number
}

/**
 * A row in view: the element, the tool call or thinking it shows (flat
 * ones only), its top in the view, and for a tool card the first of its
 * code blocks in view (named by its preview id), with its top.
 */
export interface Seen extends Place {
  item: string | null
  block: { id: string; top: number } | null
}

const itemOf = (row: Element) => row.getAttribute(TOOL_CALL_ATTRIBUTE) ?? row.getAttribute(THINKING_ATTRIBUTE)

/** The conversation's rows in view, first to last, with their tops relative to the view's. */
export function rowsInView(scroll: Element, content: Element): Seen[] {
  const view = scroll.getBoundingClientRect()
  const rows = content.children
  // The rows go down the page in order: find the first one in view by halves.
  let low = 0
  let high = rows.length
  while (low < high) {
    const mid = (low + high) >> 1
    if (rows[mid].getBoundingClientRect().bottom <= view.top) low = mid + 1
    else high = mid
  }
  const seen: Seen[] = []
  for (let i = low; i < rows.length; i++) {
    const row = rows[i]
    const rect = row.getBoundingClientRect()
    if (rect.top >= view.bottom) break
    let block: Seen["block"] = null
    if (row.hasAttribute(TOOL_CALL_ATTRIBUTE)) {
      for (const code of row.querySelectorAll(`[${CODE_BLOCK_ATTRIBUTE}]`)) {
        const box = code.getBoundingClientRect()
        if (box.bottom <= view.top) continue
        if (box.top < view.bottom) block = { id: code.getAttribute(CODE_BLOCK_ATTRIBUTE)!, top: box.top - view.top }
        break
      }
    }
    seen.push({ element: row, item: itemOf(row), top: rect.top - view.top, block })
  }
  return seen
}

/** A code block of a card, while it is shown. */
const codeBlockIn = (card: Element, id: string) => {
  const code = card.querySelector(`[${CODE_BLOCK_ATTRIBUTE}="${CSS.escape(id)}"]`)
  return code && code.getClientRects().length > 0 ? code : null
}

/**
 * Where to keep what was in view once the turn's cards moved into their
 * groups. The kept card, rendered anew, open, in its group, comes first,
 * as what the reader looks at: the code block of it that was in view, so
 * what they read stays put even while what is above it in the card is laid
 * out anew (a code block rendered anew has a placeholder size until it is
 * laid out in view), else the card's top. Then the first row that stayed.
 * Else the first card or thinking that closed, or the group it folded
 * into, at the top of the view at the highest.
 */
export function restingPlace(seen: readonly Seen[], content: Element): Place | null {
  const again = (row: Seen) => (row.item === null ? null : toolItemElement(row.item, content))
  for (const row of seen) {
    if (row.element.isConnected) continue
    const card = again(row)
    if (card?.hasAttribute(TOOL_CALL_ATTRIBUTE) && card.getAttribute("data-state") === "open") {
      const code = row.block && codeBlockIn(card, row.block.id)
      return code && row.block ? { element: code, top: row.block.top } : { element: card, top: row.top }
    }
  }
  const stayed = seen.find((row) => row.element.isConnected)
  if (stayed) return stayed
  for (const row of seen) {
    const shown = again(row) ?? (row.item === null ? null : toolGroupElement(row.item, content))
    if (shown) return { element: shown, top: Math.max(row.top, 0) }
  }
  return null
}

/**
 * Where to keep a clicked card or thinking block held by the conversation
 * once its turn ended and it was rendered anew in its group, when what was
 * held is its own toggle: that toggle again; else the card itself (a
 * group's only card has no toggle of its own); else the group it folded
 * into, in view. Null for anything else held (a toggle inside a card,
 * such as a note's): what was in view decides then (`restingPlace`).
 */
export function heldPlace(held: Place, content: Element): Place | null {
  const root = rootOfToggle(held.element)
  const id = root?.getAttribute(TOOL_CALL_ATTRIBUTE) ?? root?.getAttribute(THINKING_ATTRIBUTE)
  if (!id) return null
  const item = toolItemElement(id, content)
  const toggle = item?.querySelector(TRIGGER)
  if (toggle) return { element: toggle, top: held.top }
  if (item) return { element: item, top: held.top }
  const group = toolGroupElement(id, content)?.querySelector(TRIGGER)
  return group ? { element: group, top: Math.max(held.top, 0) } : null
}
