// @vitest-environment happy-dom
import { act, cleanup, fireEvent, render, screen } from "@testing-library/react"
import type { ReactNode } from "react"
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"

import { TooltipProvider } from "@/components/ui/tooltip"
import { COPY_DONE_MS, COPY_FAILED_MS } from "@/hooks/use-copy"

import { CopyButton } from "./copy-button"

// Copied as it is, the edges' blank space too.
const TEXT = "  First line\n  indented `second` line\n"

beforeEach(() => {
  vi.useFakeTimers()
})

afterEach(() => {
  cleanup()
  vi.useRealTimers()
  Reflect.deleteProperty(navigator, "clipboard")
})

const wrap = (ui: ReactNode) => <TooltipProvider>{ui}</TooltipProvider>
const copyButton = () => screen.getByRole("button", { name: "Copy" })
const tooltipText = () => screen.queryAllByRole("tooltip").map((t) => t.textContent)
const advance = async (ms: number) => {
  await act(async () => {
    await vi.advanceTimersByTimeAsync(ms)
  })
}
const press = async (button: HTMLElement) => {
  await act(async () => {
    fireEvent.click(button)
  })
}

function stubClipboard(writeText: (text: string) => Promise<void>) {
  const spy = vi.fn(writeText)
  Object.defineProperty(navigator, "clipboard", { value: { writeText: spy }, configurable: true })
  return spy
}

describe("CopyButton", () => {
  const view = () => render(wrap(<CopyButton text={TEXT} />))

  it("copies the text as it is and shows a check for a moment", async () => {
    const writeText = stubClipboard(async () => {})
    view()
    await press(copyButton())
    expect(writeText).toHaveBeenCalledWith(TEXT)
    expect(copyButton().getAttribute("data-copy")).toBe("copied")
    expect(copyButton().querySelector(".lucide-check")).not.toBeNull()
    expect(document.querySelector("[aria-live]")?.textContent).toBe("Copied")
    await advance(COPY_DONE_MS)
    expect(copyButton().getAttribute("data-copy")).toBe("idle")
    expect(copyButton().querySelector(".lucide-copy")).not.toBeNull()
  })

  it("starts the check's moment over on another copy", async () => {
    stubClipboard(async () => {})
    view()
    await press(copyButton())
    await advance(1000)
    await press(copyButton())
    await advance(1000)
    expect(copyButton().getAttribute("data-copy")).toBe("copied")
    await advance(COPY_DONE_MS - 1000)
    expect(copyButton().getAttribute("data-copy")).toBe("idle")
  })

  it("says so when the clipboard refuses, for longer than a check", async () => {
    stubClipboard(() => Promise.reject(new DOMException("denied", "NotAllowedError")))
    view()
    await press(copyButton())
    expect(copyButton().getAttribute("data-copy")).toBe("failed")
    expect(copyButton().querySelector(".lucide-check")).toBeNull()
    expect(tooltipText()).toContain("Couldn't copy to the clipboard")
    expect(document.querySelector("[aria-live]")?.textContent).toBe("Couldn't copy to the clipboard")
    // Keeps the actions shown while the error is up, even when the pointer has left.
    expect(copyButton().hasAttribute("data-copy-busy")).toBe(true)
    await advance(COPY_DONE_MS)
    expect(tooltipText()).toContain("Couldn't copy to the clipboard")
    await advance(COPY_FAILED_MS - COPY_DONE_MS)
    expect(tooltipText()).not.toContain("Couldn't copy to the clipboard")
    expect(copyButton().hasAttribute("data-copy-busy")).toBe(false)
  })

  it("says so without a clipboard at all", async () => {
    // As on a page served over plain HTTP.
    Object.defineProperty(navigator, "clipboard", { value: undefined, configurable: true })
    view()
    await press(copyButton())
    expect(copyButton().getAttribute("data-copy")).toBe("failed")
    expect(tooltipText()).toContain("Couldn't copy to the clipboard")
  })

  it("leaves no timer behind when it goes during the check", async () => {
    stubClipboard(async () => {})
    const { unmount } = view()
    await press(copyButton())
    expect(vi.getTimerCount()).toBeGreaterThan(0)
    unmount()
    expect(vi.getTimerCount()).toBe(0)
  })

  it("starts no timer for a copy that ends after it went", async () => {
    let done = () => {}
    stubClipboard(() => new Promise<void>((resolve) => (done = resolve)))
    const { unmount } = view()
    await press(copyButton())
    unmount()
    await act(async () => done())
    expect(vi.getTimerCount()).toBe(0)
  })

  it("shows how the latest copy went when an earlier one ends after it", async () => {
    const ends: Array<(ok: boolean) => void> = []
    stubClipboard(() => new Promise<void>((resolve, reject) => ends.push((ok) => (ok ? resolve() : reject(new Error("denied"))))))
    view()
    await press(copyButton())
    await press(copyButton())
    await act(async () => ends[1](true))
    await act(async () => ends[0](false))
    expect(copyButton().getAttribute("data-copy")).toBe("copied")
  })

  it("says what it copies where it is given a name", async () => {
    const writeText = stubClipboard(async () => {})
    render(wrap(<CopyButton text="CIRCUS_WORKTREE" label="Copy CIRCUS_WORKTREE" />))
    const button = screen.getByRole("button", { name: "Copy CIRCUS_WORKTREE" })
    await press(button)
    expect(writeText).toHaveBeenCalledWith("CIRCUS_WORKTREE")
    // The name stays; the check and the announcement say how it went.
    expect(button.getAttribute("aria-label")).toBe("Copy CIRCUS_WORKTREE")
    expect(button.querySelector(".lucide-check")).not.toBeNull()
  })
})
