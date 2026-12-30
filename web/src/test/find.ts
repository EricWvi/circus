// A text preview's find (components/library/text-find.ts) in DOM tests:
// happy-dom has no CSS Custom Highlight API, so a stand-in records the
// ranges marked, and the search's CodeMirror module is loaded beforehand
// (it loads on the real clock, which the tests hold still).

import { fireEvent, within } from "@testing-library/react"
import { vi } from "vitest"

import { loadTextFind } from "@/components/library/text-find"

/** Loads the search before the tests: call it in `beforeAll`. */
export const preloadTextFind = () => loadTextFind()

/**
 * Puts in a stand-in for `Highlight` and `CSS.highlights`; `marked(name)`
 * gives the text of each range of that highlight, and `restore` takes it
 * out again.
 */
export function stubHighlights() {
  const registry = new Map<string, Set<Range>>()
  class StubHighlight extends Set<Range> {
    priority = 0
  }
  vi.stubGlobal("Highlight", StubHighlight)
  // happy-dom's CSS takes no new property: one built on it has the registry too.
  const css: typeof CSS = Object.create(CSS)
  Object.defineProperty(css, "highlights", { value: registry })
  vi.stubGlobal("CSS", css)
  return {
    marked: (name: "find-match" | "find-current") => [...(registry.get(name) ?? [])].map((range) => range.toString()),
    restore: () => vi.unstubAllGlobals(),
  }
}

/** How many times `query` stands in the code view's lines, case aside, none overlapping. */
export function occurrences(code: Element, query: string): number {
  const q = query.toLowerCase()
  let count = 0
  for (const line of code.querySelector("code")!.children) {
    const text = (line.textContent ?? "").toLowerCase()
    for (let at = text.indexOf(q); at >= 0; at = text.indexOf(q, at + q.length)) count++
  }
  return count
}

/** The find box in `root`, its field and its count. */
export function findBox(root: HTMLElement) {
  const box = root.querySelector<HTMLElement>("[data-find-box]")
  if (!box) return null
  return {
    box,
    input: within(box).getByRole("textbox") as HTMLInputElement,
    count: () => box.querySelector("[data-find-count] [role=status]")?.textContent ?? "",
    button: (name: string) => within(box).getByRole("button", { name }),
  }
}

/** The find key as this platform has it (happy-dom's is not a Mac's): Ctrl+F. */
export const pressFindKey = (target: Element) => fireEvent.keyDown(target, { key: "f", code: "KeyF", ctrlKey: true, bubbles: true, cancelable: true })
