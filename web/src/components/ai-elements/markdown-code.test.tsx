// @vitest-environment happy-dom
import { act, cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react"
import { mermaid } from "@streamdown/mermaid"
import type { ReactNode } from "react"
import { Streamdown } from "streamdown"
import { afterEach, describe, expect, it, vi } from "vitest"

import { linesCache } from "@/components/code/use-code-lines"
import { TooltipProvider } from "@/components/ui/tooltip"
import { i18n } from "@/i18n/i18n"

import { CodePreviewProvider } from "./code-preview"
import { PREVIEW_ID_ATTRIBUTE } from "./code-preview-context"
import { codeComponents, codeComponentsWithDiagrams, FENCE_LINES } from "./markdown-code"

afterEach(async () => {
  cleanup()
  Reflect.deleteProperty(navigator, "clipboard")
  await i18n.changeLanguage("en")
})

const wrap = (ui: ReactNode) => <TooltipProvider>{ui}</TooltipProvider>
const fences = () => [...document.querySelectorAll("[data-code-fence]")]
const fenceLines = (fence: Element) => [...fence.querySelectorAll("pre > code > span")].map((line) => line.textContent)

describe("a fence in Markdown", () => {
  it("shows in the shared code block, its language as written over it, with line numbers", async () => {
    render(wrap(<Streamdown components={codeComponents}>{"Text\n\n```TS\nconst a = 1\nlet b = 2\n\n```\n"}</Streamdown>))
    const [fence] = fences()
    expect(fence).toBeDefined()
    expect(fence!.getAttribute("data-language")).toBe("typescript")
    expect(fence!.querySelector("[data-code-fence-header]")?.textContent).toBe("TS")
    // The last line breaks go, as Streamdown's own block dropped them.
    expect(fenceLines(fence!)).toEqual(["const a = 1", "let b = 2"])
    expect(fence!.querySelector("code")?.className).toContain("counter-reset:line")
    // Capped, about as tall as Streamdown's block was.
    expect(fence!.querySelector<HTMLElement>(".scroll-fade")?.style.getPropertyValue("--code-block-lines")).toBe(String(FENCE_LINES))
    await waitFor(() => expect(fence!.querySelector(".code-keyword")?.textContent).toBe("const"))
  })

  it("copies its code from its header, and says so in Chinese too", async () => {
    const writeText = vi.fn(async (_text: string) => {})
    Object.defineProperty(navigator, "clipboard", { value: { writeText }, configurable: true })
    await i18n.changeLanguage("zh-CN")
    render(wrap(<Streamdown components={codeComponents}>{"```py\nprint('hi')\n```"}</Streamdown>))
    await act(async () => {
      fireEvent.click(screen.getByRole("button", { name: "复制代码" }))
    })
    expect(writeText).toHaveBeenCalledWith("print('hi')")
  })

  it("has a header with only the copy button without a language, and is plain text", () => {
    render(wrap(<Streamdown components={codeComponents}>{"```\nsome output\n```"}</Streamdown>))
    const [fence] = fences()
    expect(fence!.getAttribute("data-language")).toBe("text")
    expect(fence!.querySelector("[data-code-fence-header]")?.textContent).toBe("")
    expect(screen.getByRole("button", { name: "Copy code" })).toBeTruthy()
    expect(fenceLines(fence!)).toEqual(["some output"])
  })

  it("leaves inline code as Streamdown has it", () => {
    render(wrap(<Streamdown components={codeComponents}>{"Run `npm test` now."}</Streamdown>))
    expect(fences()).toEqual([])
    expect(document.querySelector('[data-streamdown="inline-code"]')?.textContent).toBe("npm test")
  })

  it("hands a Mermaid fence to Streamdown's diagram where the plugin draws them, and shows it as code elsewhere", async () => {
    const chart = "```mermaid\ngraph LR\n  A --> B\n```"
    render(wrap(<Streamdown components={codeComponentsWithDiagrams} plugins={{ mermaid }}>{chart}</Streamdown>))
    await waitFor(() => expect(document.querySelector('[data-streamdown="mermaid-block"]')).not.toBeNull())
    expect(fences()).toEqual([])
    cleanup()
    render(wrap(<Streamdown components={codeComponents}>{chart}</Streamdown>))
    expect(fences().map((fence) => fence.querySelector("[data-code-fence-header]")?.textContent)).toEqual(["mermaid"])
    expect(document.querySelector('[data-streamdown="mermaid-block"]')).toBeNull()
  })

  it("keeps its end in view while it streams in, unless scrolled away from, and starts at its top once complete", () => {
    // happy-dom lays nothing out: every box is taller than it shows, and keeps where it is scrolled to.
    const scrolled = new WeakMap<Element, number>()
    vi.spyOn(HTMLElement.prototype, "scrollHeight", "get").mockImplementation(() => 900)
    vi.spyOn(HTMLElement.prototype, "clientHeight", "get").mockImplementation(() => 200)
    vi.spyOn(HTMLElement.prototype, "scrollTop", "get").mockImplementation(function (this: HTMLElement) {
      return scrolled.get(this) ?? 0
    })
    vi.spyOn(HTMLElement.prototype, "scrollTop", "set").mockImplementation(function (this: HTMLElement, top: number) {
      scrolled.set(this, Math.max(0, Math.min(top, 700)))
    })
    try {
      const code = Array.from({ length: 60 }, (_, i) => `line ${i + 1}`).join("\n")
      const reply = (text: string, animating: boolean) =>
        wrap(
          <Streamdown components={codeComponents} isAnimating={animating}>
            {text}
          </Streamdown>,
        )
      const box = () => fences()[0]!.querySelector<HTMLElement>(".scroll-fade")!
      const { rerender } = render(reply(`\`\`\`\n${code}`, true))
      expect(box().scrollTop).toBe(700)
      // Scrolled up by hand: it stays there as the stream goes on and ends.
      box().scrollTop = 100
      fireEvent.scroll(box())
      rerender(reply(`\`\`\`\n${code}\nline 61`, true))
      rerender(reply(`\`\`\`\n${code}\nline 61\n\`\`\`\n`, false))
      expect(box().scrollTop).toBe(100)
      cleanup()
      render(reply(`\`\`\`\n${code}\n\`\`\`\n`, false))
      expect(box().scrollTop).toBe(0)
    } finally {
      vi.restoreAllMocks()
    }
  })

  it("streams in: colored as it grows, kept out of the cache until it is complete", async () => {
    const size = linesCache.size
    const reply = (text: string, animating: boolean) =>
      wrap(
        <Streamdown components={codeComponents} isAnimating={animating}>
          {text}
        </Streamdown>,
      )
    const { rerender } = render(reply("Here:\n\n```ts\nconst streamed = 1\nconst", true))
    const [fence] = fences()
    expect(fenceLines(fence!)).toEqual(["const streamed = 1", "const"])
    await waitFor(() => expect(fence!.querySelector(".code-keyword")).not.toBeNull())
    expect(linesCache.size).toBe(size)
    rerender(reply("Here:\n\n```ts\nconst streamed = 1\nconst more = 2", true))
    expect(fenceLines(fences()[0]!)).toEqual(["const streamed = 1", "const more = 2"])
    expect(linesCache.size).toBe(size)
    rerender(reply("Here:\n\n```ts\nconst streamed = 1\nconst more = 2\n```\n", false))
    expect(fences()[0]).toBe(fence)
    await waitFor(() => expect(linesCache.size).toBe(size + 1))
  })
})

describe("a fence's enlarge button", () => {
  const withDialog = (markdown: string, animating = false) =>
    wrap(
      <CodePreviewProvider>
        <Streamdown components={codeComponents} isAnimating={animating}>
          {markdown}
        </Streamdown>
      </CodePreviewProvider>,
    )
  const enlargeButtons = () => screen.queryAllByRole("button", { name: /^Enlarge / })
  const dialogLines = () => [...screen.getByRole("dialog").querySelectorAll("pre > code > span")].map((line) => line.textContent)
  const closeDialog = async () => {
    fireEvent.keyDown(screen.getByRole("dialog"), { key: "Escape" })
    // The dialog gives focus back once it has gone, a task later.
    await act(() => new Promise((resolve) => setTimeout(resolve, 0)))
  }

  it("sits in the header before the copy button, and opens the fence in the dialog, titled by its language as written", async () => {
    render(withDialog("```TS\nconst a = 1\nlet b = 2\n```"))
    const header = fences()[0]!.querySelector("[data-code-fence-header]")!
    const buttons = [...header.querySelectorAll("button")].map((button) => button.getAttribute("aria-label"))
    expect(buttons).toEqual(["Enlarge TS", "Copy code"])
    const button = screen.getByRole("button", { name: "Enlarge TS" })
    button.focus()
    fireEvent.click(button)
    const dialog = screen.getByRole("dialog", { name: "TS" })
    expect(dialogLines()).toEqual(["const a = 1", "let b = 2"])
    // Line numbers, the fence's colors, and the title as it is written (not a path cut from its start).
    expect(dialog.querySelector("code")?.className).toContain("counter-reset:line")
    await waitFor(() => expect(dialog.querySelector(".code-keyword")?.textContent).toBe("const"))
    expect(screen.getByRole("heading", { name: "TS" }).className).not.toContain("direction:rtl")
    await closeDialog()
    expect(document.activeElement).toBe(button)
  })

  it("is titled Code, or 代码, for a fence without a language", async () => {
    await i18n.changeLanguage("zh-CN")
    render(withDialog("```\nplain\n```"))
    fireEvent.click(screen.getByRole("button", { name: "放大查看：代码" }))
    expect(screen.getByRole("dialog", { name: "代码" })).toBeTruthy()
  })

  it("is the fence's only enlarge button, even when its code doesn't fit", () => {
    vi.spyOn(HTMLElement.prototype, "scrollHeight", "get").mockImplementation(() => 900)
    vi.spyOn(HTMLElement.prototype, "clientHeight", "get").mockImplementation(() => 200)
    try {
      render(withDialog(`\`\`\`go\n${"x := 1\n".repeat(40)}\`\`\``))
      expect(enlargeButtons().map((button) => button.closest("[data-code-fence-header]") !== null)).toEqual([true])
    } finally {
      vi.restoreAllMocks()
    }
  })

  it("isn't there where no preview dialog is provided", () => {
    render(wrap(<Streamdown components={codeComponents}>{"```ts\nconst a = 1\n```"}</Streamdown>))
    expect(fences()).toHaveLength(1)
    expect(enlargeButtons()).toEqual([])
    expect(screen.getByRole("button", { name: "Copy code" })).toBeTruthy()
  })

  it("names each fence apart, two alike in one message too, and gives focus back to the one opened", async () => {
    const fence = "```sh\necho same\n```"
    const { rerender } = render(withDialog(`${fence}\n\nText.\n\n${fence}`))
    const ids = enlargeButtons().map((button) => button.getAttribute(PREVIEW_ID_ATTRIBUTE))
    expect(ids).toHaveLength(2)
    expect(new Set(ids).size).toBe(2)
    // The same across renders of the same fences.
    rerender(withDialog(`${fence}\n\nText.\n\n${fence}`))
    expect(enlargeButtons().map((button) => button.getAttribute(PREVIEW_ID_ATTRIBUTE))).toEqual(ids)
    const second = enlargeButtons()[1]!
    second.focus()
    fireEvent.click(second)
    await closeDialog()
    expect(document.activeElement).toBe(second)
  })

  it("shows a fence's code as it streams in, in the open dialog", () => {
    const { rerender } = render(withDialog("```py\nprint(1)", true))
    fireEvent.click(screen.getByRole("button", { name: "Enlarge py" }))
    expect(dialogLines()).toEqual(["print(1)"])
    rerender(withDialog("```py\nprint(1)\nprint(2)", true))
    expect(dialogLines()).toEqual(["print(1)", "print(2)"])
    rerender(withDialog("```py\nprint(1)\nprint(2)\nprint(3)\n```\n", false))
    expect(dialogLines()).toEqual(["print(1)", "print(2)", "print(3)"])
    expect(screen.getByRole("dialog", { name: "py" })).toBeTruthy()
  })
})
