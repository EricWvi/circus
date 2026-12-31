// @vitest-environment happy-dom
import { afterEach, describe, expect, it } from "vitest"

import { inPageTarget } from "./in-page-link"

afterEach(() => {
  document.body.innerHTML = ""
})

/** Two replies, each with a footnote numbered 1, as each turn numbers its own from 1. */
function twoReplies() {
  document.body.innerHTML = `
    <div id="log">
      <div data-reply="first">
        <p>One<sup><a id="user-content-fnref-1" href="#user-content-fn-1">1</a></sup></p>
        <ol><li id="user-content-fn-1">First reply's note <a href="#user-content-fnref-1">back</a></li></ol>
      </div>
      <div data-reply="second">
        <p>Two<sup><a id="user-content-fnref-1" href="#user-content-fn-1">1</a></sup></p>
        <ol><li id="user-content-fn-1">Second reply's note <a href="#user-content-fnref-1">back</a></li></ol>
      </div>
    </div>`
  const reply = (name: string) => document.querySelector(`[data-reply="${name}"]`)!
  return { first: reply("first"), second: reply("second") }
}

describe("a link within the text", () => {
  it("finds its own reply's footnote, not another reply's with the same number", () => {
    const { first, second } = twoReplies()
    for (const reply of [first, second]) {
      const ref = reply.querySelector("sup a")!
      const note = inPageTarget(ref, ref.getAttribute("href")!)
      expect(note).toBe(reply.querySelector("li"))
    }
  })

  it("goes back to its own reply's reference", () => {
    const { first, second } = twoReplies()
    for (const reply of [first, second]) {
      const back = reply.querySelector("li a")!
      expect(inPageTarget(back, back.getAttribute("href")!)).toBe(reply.querySelector("sup a"))
    }
  })

  it("finds nothing for an id that isn't there, an empty one or one that can't be decoded", () => {
    const { first } = twoReplies()
    const ref = first.querySelector("sup a")!
    expect(inPageTarget(ref, "#user-content-fn-9")).toBeNull()
    expect(inPageTarget(ref, "#")).toBeNull()
    expect(inPageTarget(ref, "#%E0%A4%A")).toBeNull()
  })
})
