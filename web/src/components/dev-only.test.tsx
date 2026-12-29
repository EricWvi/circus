// @vitest-environment happy-dom
import { cleanup, render } from "@testing-library/react"
import { afterEach, describe, expect, it, vi } from "vitest"

import { DevOnly } from "./dev-only"

// The user's developer mode, and whether this build marks what it shows.
const developer = vi.hoisted(() => ({ mode: false, mark: true }))
vi.mock("@/hooks/use-developer-mode", () => ({
  useDeveloperMode: () => developer.mode,
  get MARK_DEV_ONLY() {
    return developer.mark
  },
}))

afterEach(() => {
  cleanup()
  developer.mode = false
  developer.mark = true
})

const shown = () => document.querySelector<HTMLElement>("[data-dev-only]")

describe("developer-only content", () => {
  it("shows nothing outside developer mode", () => {
    render(
      <p>
        Sentence<DevOnly>: detail</DevOnly>
        <DevOnly block>
          <span>row</span>
        </DevOnly>
      </p>,
    )
    expect(shown()).toBeNull()
    expect(document.body.textContent).toBe("Sentence")
  })

  it("is a piece of a sentence, or a whole row with the row's own classes, in developer mode", () => {
    developer.mode = true
    render(
      <div>
        <p>
          Sentence<DevOnly>: detail</DevOnly>
        </p>
        <DevOnly block className="-mt-4">
          <p>row</p>
        </DevOnly>
      </div>,
    )
    const [inline, block] = [...document.querySelectorAll<HTMLElement>("[data-dev-only]")]
    expect(inline!.tagName).toBe("SPAN")
    expect(inline!.dataset.devOnly).toBe("inline")
    expect(inline!.parentElement!.textContent).toBe("Sentence: detail")
    expect(block!.tagName).toBe("DIV")
    expect(block!.dataset.devOnly).toBe("block")
    expect(block!.classList.contains("-mt-4")).toBe(true)
  })

  it("is marked with its tint in the mock build", () => {
    developer.mode = true
    render(
      <>
        <DevOnly>detail</DevOnly>
        <DevOnly block>row</DevOnly>
      </>,
    )
    const [inline, block] = [...document.querySelectorAll<HTMLElement>("[data-dev-only]")]
    expect(inline!.classList.contains("bg-dev-only")).toBe(true)
    // The marking takes no room: never padding, a border or a margin.
    expect(inline!.className).not.toMatch(/(^|\s)-?(p[xytrbl]?|m[xytrbl]?|border)-/)
    // Nor anything that changes where its text wraps.
    expect(inline!.className).not.toMatch(/box-decoration/)
    expect(block!.classList.contains("bg-dev-only")).toBe(true)
    expect(block!.className).not.toMatch(/(^|\s)-?(p[xytrbl]?|m[xytrbl]?|border)-/)
  })

  it("is not marked in a server build", () => {
    developer.mode = true
    developer.mark = false
    render(
      <>
        <DevOnly>detail</DevOnly>
        <DevOnly block className="-mt-4">
          row
        </DevOnly>
      </>,
    )
    const [inline, block] = [...document.querySelectorAll<HTMLElement>("[data-dev-only]")]
    expect(inline!.className).toBe("")
    expect(block!.className).toBe("-mt-4")
  })
})
