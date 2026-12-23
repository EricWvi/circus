// @vitest-environment happy-dom
import { cleanup, render, waitFor } from "@testing-library/react"
import { afterEach, describe, expect, it, vi } from "vitest"

import { CodeBlock } from "@/components/ai-elements/code-block"

import { loadLanguage } from "./languages"
import { HIGHLIGHT_MAX_CHARS, linesCache } from "./use-code-lines"

// The highlighter loads only once the test lets it.
const gate = vi.hoisted(() => {
  let open = () => {}
  const opened = new Promise<void>((resolve) => (open = resolve))
  return { open, opened, requested: false }
})
vi.mock("./static-highlight", async (importOriginal) => {
  gate.requested = true
  await gate.opened
  return importOriginal()
})

afterEach(cleanup)

const lines = (root: ParentNode) => [...root.querySelectorAll("pre > code > span")].map((line) => line.textContent)
const coloredText = (root: ParentNode) => [...root.querySelectorAll('pre [class^="code-"]')].map((piece) => piece.textContent)

describe("a code block's coloring", () => {
  it("shows the text plain until the highlighter and the language have loaded, then the same text colored", async () => {
    const code = "const a = 1 // one\nlet b = 'two'"
    await loadLanguage("typescript")
    const { container } = render(<CodeBlock code={code} language="ts" />)
    expect(container.querySelector("[data-language]")?.getAttribute("data-language")).toBe("typescript")
    expect(lines(container)).toEqual(["const a = 1 // one", "let b = 'two'"])
    expect(coloredText(container)).toEqual([])
    await waitFor(() => expect(gate.requested).toBe(true))
    gate.open()
    await waitFor(() => expect(coloredText(container)).toContain("const"))
    expect(coloredText(container)).toEqual(expect.arrayContaining(["const", "// one", "let", "'two'"]))
    expect(lines(container)).toEqual(["const a = 1 // one", "let b = 'two'"])
  })

  it("colors code it has colored before at once, from the cache", async () => {
    const code = "export function f() { return 1 }"
    const first = render(<CodeBlock code={code} language="typescript" />)
    await waitFor(() => expect(coloredText(first.container)).toContain("function"))
    first.unmount()
    const again = render(<CodeBlock code={code} language="typescript" />)
    expect(coloredText(again.container)).toContain("function")
  })

  it("colors short code at once once everything has loaded, and long code soon after", async () => {
    await loadLanguage("python")
    const short = render(<CodeBlock code={"def g():\n    pass  # x"} language="py" />)
    expect(coloredText(short.container)).toEqual(expect.arrayContaining(["def", "pass", "# x"]))
    const long = `${"x = 1\n".repeat(2000)}def h(): pass`
    const shown = render(<CodeBlock code={long} language="python" />)
    expect(coloredText(shown.container)).toEqual([])
    await waitFor(() => expect(coloredText(shown.container)).toContain("def"))
  })

  it("leaves text over the limit plain, and keeps none of it", async () => {
    const code = `// ${"x".repeat(HIGHLIGHT_MAX_CHARS)}`
    const size = linesCache.size
    const { container } = render(<CodeBlock code={code} language="typescript" />)
    await new Promise((resolve) => setTimeout(resolve, 50))
    expect(coloredText(container)).toEqual([])
    expect(lines(container)).toEqual([code])
    expect(linesCache.size).toBe(size)
  })

  it("colors plain text, the plain option and code still streaming without the cache", async () => {
    const size = linesCache.size
    const plain = render(<CodeBlock code="const never = 1" language="typescript" plain />)
    const text = render(<CodeBlock code="const never = 1" language="log" />)
    const streaming = render(<CodeBlock code="const streamed = 1" language="typescript" streaming />)
    await waitFor(() => expect(coloredText(streaming.container)).toContain("const"))
    expect(coloredText(plain.container)).toEqual([])
    expect(coloredText(text.container)).toEqual([])
    expect(linesCache.size).toBe(size)
  })

  it("colors text that arrives while a parse is under way, once that parse is done", async () => {
    const start = `${"let v = 1\n".repeat(600)}let w`
    const { container, rerender } = render(<CodeBlock code={start} language="typescript" streaming />)
    // Before any coloring has come: the first parse is under way.
    expect(coloredText(container)).toEqual([])
    rerender(<CodeBlock code={`${start} = 2\nconst last = "end"`} language="typescript" streaming />)
    await waitFor(() => expect(coloredText(container)).toContain('"end"'))
    const lastLine = container.querySelector("pre > code > span:last-child")!
    expect([...lastLine.querySelectorAll('[class^="code-"]')].map((piece) => piece.textContent)).toEqual(["const", "=", '"end"'])
  })

  it("never shows one language's colors for another's", async () => {
    await loadLanguage("python")
    const code = `${"const x = 1\n".repeat(600)}const y = 2`
    const { container, rerender } = render(<CodeBlock code={code} language="typescript" />)
    await waitFor(() => expect(coloredText(container)).toContain("const"))
    rerender(<CodeBlock code={code} language="python" />)
    // The same text, plain until it is colored as Python, where `const` is no keyword.
    expect(coloredText(container)).toEqual([])
    expect(lines(container)).toEqual(code.split("\n"))
    await waitFor(() => expect(coloredText(container)).toContain("1"))
    expect(coloredText(container)).not.toContain("const")
  })

  it("colors code as it grows, the new part plain until then, and never shows other code's colors", async () => {
    const base = `${"let v = 1\n".repeat(600)}`
    const { container, rerender } = render(<CodeBlock code={`${base}let w`} language="typescript" streaming />)
    await waitFor(() => expect(coloredText(container).length).toBeGreaterThan(0))
    rerender(<CodeBlock code={`${base}let w = "grown"`} language="typescript" streaming />)
    // At once: the same text, the earlier lines still colored.
    expect(lines(container).at(-1)).toBe('let w = "grown"')
    expect(coloredText(container).length).toBeGreaterThan(1000)
    await waitFor(() => expect(coloredText(container)).toContain('"grown"'))
    // Other code, too long to color during the render: all plain until its own colors come.
    const other = `${"var other = 2\n".repeat(600)}var end`
    rerender(<CodeBlock code={other} language="typescript" streaming />)
    expect(lines(container)).toEqual(other.split("\n"))
    expect(coloredText(container)).toEqual([])
    await waitFor(() => expect(coloredText(container)).toContain("var"))
  })
})
