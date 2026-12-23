// @vitest-environment happy-dom
import { act, cleanup, fireEvent, render, screen } from "@testing-library/react"
import { useContext } from "react"
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"

import { i18n } from "@/i18n/i18n"

import { CodeBlock } from "./code-block"
import { CodePreviewProvider } from "./code-preview"
import { type CodePreview, CodePreviewContext, type CodeScroll, CodeScrollContext } from "./code-preview-context"

// happy-dom lays nothing out: every box has the sizes set here, and the
// observers report a change when the test says so.
let sizes = { scrollWidth: 300, clientWidth: 300, scrollHeight: 200, clientHeight: 200 }
const observers: { callback: () => void; targets: Element[] }[] = []

beforeEach(() => {
  for (const name of Object.keys(sizes) as (keyof typeof sizes)[]) {
    vi.spyOn(HTMLElement.prototype, name, "get").mockImplementation(() => sizes[name])
  }
  vi.stubGlobal(
    "ResizeObserver",
    class {
      targets: Element[] = []
      constructor(callback: () => void) {
        observers.push({ callback, targets: this.targets })
      }
      observe(target: Element) {
        this.targets.push(target)
      }
      disconnect() {}
    },
  )
})

afterEach(async () => {
  cleanup()
  vi.restoreAllMocks()
  vi.unstubAllGlobals()
  observers.length = 0
  sizes = { scrollWidth: 300, clientWidth: 300, scrollHeight: 200, clientHeight: 200 }
  await i18n.changeLanguage("en")
})

/** The layout changes; the observers watching `only` (all by default) report it. */
const resized = (next: Partial<typeof sizes>, only?: Element) => {
  sizes = { ...sizes, ...next }
  act(() => {
    for (const { callback, targets } of observers) if (!only || targets.includes(only)) callback()
  })
}

const code = "line one is long enough to scroll sideways\nline two\nline three"

function renderBlock(onOpen = () => {}, { provider = true, capHeight = true } = {}) {
  const block = (
    <CodeBlock
      code={code}
      language="log"
      capHeight={capHeight}
      showLineNumbers
      preview={{ id: "tool:1:output", title: "Output", onOpen }}
    />
  )
  return render(provider ? <CodePreviewProvider>{block}</CodePreviewProvider> : block)
}

const enlarge = () => screen.queryByRole("button", { name: "Enlarge Output" })

describe("a code block's enlarge button", () => {
  it("shows only while the code overflows its box, either way", () => {
    renderBlock()
    expect(enlarge()).toBeNull()
    resized({ scrollHeight: 600 })
    expect(enlarge()).toBeTruthy()
    resized({ scrollHeight: 200 })
    expect(enlarge()).toBeNull()
    resized({ scrollWidth: 900 })
    expect(enlarge()).toBeTruthy()
  })

  it("shows for a block that isn't height capped when it is too wide", () => {
    sizes.scrollWidth = 900
    renderBlock(() => {}, { capHeight: false })
    expect(enlarge()).toBeTruthy()
  })

  it("allows for fractional sizes", () => {
    sizes.scrollWidth = 300.8
    renderBlock()
    expect(enlarge()).toBeNull()
  })

  it("shows when only the code's width grows, as a font loads", () => {
    const { container } = renderBlock()
    const pre = container.querySelector("pre")!
    // The pre is as wide as the code, so its own size tells.
    expect(pre.className).toContain("w-max")
    resized({ scrollWidth: 900 }, pre)
    expect(enlarge()).toBeTruthy()
  })

  it("measures again once web fonts have loaded", async () => {
    let loaded = () => {}
    const ready = new Promise<void>((resolve) => (loaded = resolve))
    Object.defineProperty(document, "fonts", {
      configurable: true,
      value: { ready, addEventListener() {}, removeEventListener() {} },
    })
    try {
      renderBlock()
      sizes.scrollWidth = 900
      expect(enlarge()).toBeNull()
      await act(async () => loaded())
      expect(enlarge()).toBeTruthy()
    } finally {
      Reflect.deleteProperty(document, "fonts")
    }
  })

  it("keeps how far the code is scrolled when the block is rendered anew", () => {
    sizes.scrollHeight = 600
    const kept = new Map<string, CodeScroll>()
    const memory = { get: (id: string) => kept.get(id), set: (id: string, at: CodeScroll) => void kept.set(id, at) }
    const block = (key: string) => (
      <CodeScrollContext.Provider value={memory}>
        <CodeBlock key={key} code={code} language="log" capHeight preview={{ id: "tool:9:output", title: "Output" }} />
      </CodeScrollContext.Provider>
    )
    const { container, rerender } = render(block("flat"))
    const box = container.querySelector<HTMLElement>(".scroll-fade")!
    box.scrollTop = 120
    fireEvent.scroll(box)
    rerender(block("grouped"))
    const again = container.querySelector<HTMLElement>(".scroll-fade")!
    expect(again).not.toBe(box)
    expect(again.scrollTop).toBe(120)
  })

  it("isn't offered without a preview dialog", () => {
    sizes.scrollHeight = 600
    renderBlock(() => {}, { provider: false })
    expect(enlarge()).toBeNull()
  })
})

describe("the preview dialog", () => {
  it("shows the block alone, scrolling sideways until wrapping is turned on", () => {
    sizes.scrollHeight = 600
    const onOpen = vi.fn()
    renderBlock(onOpen)
    fireEvent.click(enlarge()!)
    expect(onOpen).toHaveBeenCalledTimes(1)
    const dialog = screen.getByRole("dialog", { name: "Output" })
    const pre = dialog.querySelector("pre")!
    expect(pre.textContent).toContain("line one is long enough to scroll sideways")
    // The line numbers stay.
    expect(pre.querySelector("code")?.className).toContain("[counter-reset:line]")
    expect(screen.getByRole("region", { name: "Output" }).contains(pre)).toBe(true)
    // Portaled out of the conversation, it still takes the content size.
    expect(screen.getByRole("region", { name: "Output" }).classList.contains("content-size")).toBe(true)
    const wrap = screen.getByRole("switch", { name: "Wrap lines" })
    expect(wrap.getAttribute("aria-checked")).toBe("false")
    expect(pre.className).not.toContain("whitespace-pre-wrap")
    fireEvent.click(wrap)
    expect(wrap.getAttribute("aria-checked")).toBe("true")
    expect(dialog.querySelector("pre")!.className).toContain("whitespace-pre-wrap")
  })

  it("closes with Escape, gives focus back to the button and starts unwrapped again", async () => {
    sizes.scrollHeight = 600
    renderBlock()
    const button = enlarge()!
    button.focus()
    fireEvent.click(button)
    fireEvent.click(screen.getByRole("switch", { name: "Wrap lines" }))
    fireEvent.keyDown(screen.getByRole("dialog"), { key: "Escape" })
    expect(screen.queryByRole("dialog")).toBeNull()
    // The dialog gives focus back once it has gone, a task later.
    await act(() => new Promise((resolve) => setTimeout(resolve, 0)))
    expect(document.activeElement).toBe(enlarge())
    fireEvent.click(enlarge()!)
    expect(screen.getByRole("switch", { name: "Wrap lines" }).getAttribute("aria-checked")).toBe("false")
  })

  it("stays open while the block is rendered anew, and gives focus to its new button", async () => {
    sizes.scrollHeight = 600
    const block = (key: string) => (
      <CodePreviewProvider>
        <CodeBlock key={key} code={code} language="log" capHeight preview={{ id: "tool:1:output", title: "Output" }} />
      </CodePreviewProvider>
    )
    const { rerender } = render(block("flat"))
    enlarge()!.focus()
    fireEvent.click(enlarge()!)
    // The card moves into its group as the turn ends.
    rerender(block("grouped"))
    const dialog = screen.getByRole("dialog", { name: "Output" })
    fireEvent.keyDown(dialog, { key: "Escape" })
    await act(() => new Promise((resolve) => setTimeout(resolve, 0)))
    expect(document.activeElement).toBe(enlarge())
  })

  it("gives focus to what the block names when its button is gone", async () => {
    sizes.scrollHeight = 600
    const view = (withBlock: boolean) => (
      <CodePreviewProvider>
        <button type="button">card</button>
        {withBlock && (
          <CodeBlock
            code={code}
            language="log"
            capHeight
            preview={{
              id: "tool:1:output",
              title: "Output",
              focusFallback: () => screen.getByRole("button", { name: "card" }),
            }}
          />
        )}
      </CodePreviewProvider>
    )
    const { rerender } = render(view(true))
    fireEvent.click(enlarge()!)
    // The card closes: the block goes.
    rerender(view(false))
    fireEvent.keyDown(screen.getByRole("dialog"), { key: "Escape" })
    await act(() => new Promise((resolve) => setTimeout(resolve, 0)))
    expect(document.activeElement).toBe(screen.getByRole("button", { name: "card" }))
  })

  it("titles a path in full, cut from its start where it doesn't fit", () => {
    sizes.scrollHeight = 600
    render(
      <CodePreviewProvider>
        <CodeBlock code={code} language="log" capHeight preview={{ id: "r", title: "/home/eric/src/circus/README.md" }} />
      </CodePreviewProvider>,
    )
    fireEvent.click(screen.getByRole("button", { name: "Enlarge /home/eric/src/circus/README.md" }))
    const title = screen.getByRole("heading", { name: "/home/eric/src/circus/README.md" })
    expect(title.getAttribute("title")).toBe("/home/eric/src/circus/README.md")
    expect(title.className).toContain("[direction:rtl]")
    expect(title.querySelector("bdi")?.getAttribute("dir")).toBe("ltr")
  })

  it("cuts a title that is no path at its end", () => {
    render(
      <CodePreviewProvider>
        <Opener preview={{ ...opened, title: "Start the Web UI dev server", plainTitle: true }} />
      </CodePreviewProvider>,
    )
    fireEvent.click(screen.getByRole("button", { name: "open" }))
    const title = screen.getByRole("heading", { name: "Start the Web UI dev server" })
    expect(title.className).toContain("truncate")
    expect(title.className).not.toContain("[direction:rtl]")
  })

  it("starts focus on the code when its header holds actions, so a key press doesn't use one", async () => {
    render(
      <CodePreviewProvider>
        <Opener preview={{ ...opened, actions: <button type="button">Stop</button> }} />
      </CodePreviewProvider>,
    )
    fireEvent.click(screen.getByRole("button", { name: "open" }))
    await act(() => new Promise((resolve) => setTimeout(resolve, 0)))
    expect(screen.getByRole("button", { name: "Stop" })).toBeTruthy()
    expect(document.activeElement).toBe(document.querySelector("[data-code-preview-body]"))
    cleanup()
    // Without actions, where the dialog puts it: its first control.
    render(
      <CodePreviewProvider>
        <Opener preview={opened} />
      </CodePreviewProvider>,
    )
    fireEvent.click(screen.getByRole("button", { name: "open" }))
    await act(() => new Promise((resolve) => setTimeout(resolve, 0)))
    expect(document.activeElement).toBe(screen.getByRole("switch", { name: "Wrap lines" }))
  })

  it("says it in Chinese", async () => {
    await i18n.changeLanguage("zh-CN")
    sizes.scrollHeight = 600
    renderBlock()
    fireEvent.click(screen.getByRole("button", { name: "放大查看：Output" }))
    expect(screen.getByRole("switch", { name: "自动换行" })).toBeTruthy()
    cleanup()
    // A Chinese title reads as well as a path.
    render(
      <CodePreviewProvider>
        <CodeBlock code={code} language="log" capHeight preview={{ id: "tool:2:output", title: "输出" }} />
      </CodePreviewProvider>,
    )
    expect(screen.getByRole("button", { name: "放大查看：输出" })).toBeTruthy()
  })
})

const opened: CodePreview = { id: "task:1", title: "Output", code: "a\nb", language: "text", showLineNumbers: false }

/** Opens `preview` from outside a code block, as a background task's list does. */
function Opener({ preview }: { preview: CodePreview }) {
  const open = useContext(CodePreviewContext)
  return (
    <button type="button" onClick={() => open?.(preview)}>
      open
    </button>
  )
}
