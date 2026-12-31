// @vitest-environment happy-dom
// Paths in a main session's conversation open in a file's tab on
// Ctrl+click (⌘ on macOS): in prose, in a Bash card's output and in a Grep
// card's. happy-dom lays nothing out: the point's text node and offset
// (`caretPositionFromPoint`) and the path's boxes are given by the test.
import { cleanup, fireEvent, screen } from "@testing-library/react"
import { useRef } from "react"
import { MemoryRouter } from "react-router"
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"

import { seedState } from "@/api/mock/state"
import { Message, MessageContent } from "@/components/ai-elements/message"
import { SessionFilesInfoProvider } from "@/components/files/files-context"
import { TabPanelLayout } from "@/components/library/tab-panel"
import { TAB_PANEL_STORAGE_KEY } from "@/lib/tab-panel"
import type { ToolCallEvent } from "@/lib/types"
import { stubHighlights } from "@/test/find"
import { advance, renderWithBackend } from "@/test/render"

import { TextPathLinks } from "./text-path-links"
import { CodexItemCard } from "./codex-item"
import { ToolCall } from "./tool-call"

const SESSION = "web-vite"
const cwd = seedState().sessions.find((s) => s.sessionId === SESSION)!.cwd

const call = (id: string, tool: string, input: Record<string, unknown>, output: string): ToolCallEvent => ({
  kind: "tool_call",
  id,
  at: "2026-12-29T10:00:00Z",
  tool,
  input,
  status: "completed",
  output,
})

function Conversation() {
  const ref = useRef<HTMLDivElement>(null)
  return (
    <>
      <TextPathLinks target={ref} />
      <div ref={ref} data-testid="conversation">
        <Message from="assistant">
          <MessageContent>
            <p>
              The handler is in src/server/handler.go, its tests at <code>src/server/handler_test.go:12</code>, and a{" "}
              <a href="#docs">docs/design.md</a> link.
            </p>
          </MessageContent>
        </Message>
        <ToolCall agent="claude_code" event={call("b1", "Bash", { command: "ls src/lib" }, "src/lib/hooks.ts\nsrc/lib/thumbnail.py")} />
        <ToolCall agent="claude_code" event={call("b2", "Bash", { command: "cd src/lib && ls" }, "hooks.ts\nthumbnail.py")} />
        <ToolCall agent="claude_code" event={call("b3", "Bash", { command: "git diff" }, "diff --git a/web/src/x.ts b/web/src/x.ts\n--- a/web/src/x.ts\n+++ b/web/src/x.ts")} />
        <Message from="assistant">
          <MessageContent>
            <p data-testid="bare">See README.md, e.g. its first lines.</p>
          </MessageContent>
        </Message>
        <ToolCall agent="claude_code" event={call("g1", "Grep", { pattern: "Handler" }, "src/server/handler.go:14:func (h *Handler) ServeHTTP()")} />
        <CodexItemCard
          agent="codex"
          event={{
            kind: "codex_item",
            id: "codex:x1",
            at: "2026-12-29T10:00:00Z",
            status: "completed",
            item: { type: "commandExecution", command: "cat docs/design.md", cwd, output: "see src/lib/hooks.ts:7 for the hooks", exitCode: 0, durationMs: 40 },
          }}
        />
        <p data-testid="outside">Not marked: src/main.ts</p>
      </div>
    </>
  )
}

async function renderPage() {
  await renderWithBackend(
    <MemoryRouter>
      <SessionFilesInfoProvider info={{ sessionId: SESSION, title: "Vite", device: "mac", cwd, blocker: null, turnsEnded: 0 }}>
        <TabPanelLayout sessionId={SESSION}>
          <Conversation />
        </TabPanelLayout>
      </SessionFilesInfoProvider>
    </MemoryRouter>,
    { state: seedState() },
  )
  await advance(50)
}

/** The text node holding `needle` (inside `within`), and the offset of its `at`-th character. */
function textAt(needle: string, at = 2, within: Element = document.body): { node: Text; offset: number } {
  const walker = document.createTreeWalker(within, NodeFilter.SHOW_TEXT)
  for (let node = walker.nextNode() as Text | null; node; node = walker.nextNode() as Text | null) {
    const i = node.data.indexOf(needle)
    if (i >= 0) return { node, offset: i + at }
  }
  throw new Error(`no text ${needle}`)
}

/** The point (0, 0) stands at `needle`'s `at`-th character, inside its boxes. */
function pointAt(needle: string, within?: Element) {
  const { node, offset } = textAt(needle, 2, within)
  Object.defineProperty(document, "caretPositionFromPoint", { configurable: true, value: () => ({ offsetNode: node, offset }) })
  return node.parentElement!
}

const stored = () =>
  (JSON.parse(localStorage.getItem(TAB_PANEL_STORAGE_KEY) ?? "{}")[SESSION]?.tabs ?? [])
    .filter((tab: { kind: string }) => tab.kind === "file")
    .map((tab: { path: string; goTo?: { line: number } }) => [tab.path, tab.goTo?.line ?? null])

const ctrl = { ctrlKey: true, clientX: 0, clientY: 0, button: 0 }

let highlights: ReturnType<typeof stubHighlights>
beforeEach(() => {
  vi.useFakeTimers()
  window.innerWidth = 1280
  highlights = stubHighlights()
  vi.spyOn(Range.prototype, "getClientRects").mockImplementation(() => [new DOMRect(-5, -5, 10, 10)] as unknown as DOMRectList)
})
afterEach(() => {
  cleanup()
  highlights.restore()
  vi.restoreAllMocks()
  vi.useRealTimers()
  Reflect.deleteProperty(document, "caretPositionFromPoint")
  localStorage.removeItem(TAB_PANEL_STORAGE_KEY)
})

describe("paths in a conversation", () => {
  it("underline under the pointer only while Ctrl is held, with the hint, and open on Ctrl+click; the text's elements stay as they were", async () => {
    await renderPage()
    const target = pointAt("src/server/handler.go,")
    // The message's text (code blocks get their colors on their own clock).
    const paragraph = target.closest("p")!
    const html = paragraph.outerHTML
    // Without the key: nothing.
    fireEvent.pointerMove(target, { clientX: 0, clientY: 0 })
    expect(highlights.marked("text-path" as "find-match")).toEqual([])
    expect(document.querySelector("[data-text-path-hint]")).toBeNull()
    // Held: the path, without its comma, underlined; the hint by the pointer.
    fireEvent.pointerMove(target, { clientX: 0, clientY: 0, ctrlKey: true })
    expect(highlights.marked("text-path" as "find-match")).toEqual(["src/server/handler.go"])
    expect(document.querySelector("[data-text-path-hint]")!.textContent).toBe("Ctrl+click to open the file")
    expect(target.closest<HTMLElement>("[data-text-paths]")!.style.cursor).toBe("pointer")
    // Let go of the key: gone.
    fireEvent.keyUp(window, { key: "Control", ctrlKey: false })
    expect(highlights.marked("text-path" as "find-match")).toEqual([])
    expect(document.querySelector("[data-text-path-hint]")).toBeNull()
    expect(target.closest<HTMLElement>("[data-text-paths]")!.style.cursor).toBe("")
    // A plain click is the browser's: not taken, nothing opens.
    expect(fireEvent.click(target, { clientX: 0, clientY: 0, button: 0 })).toBe(true)
    await advance(50)
    expect(stored()).toEqual([])
    // Ctrl+click: opens it, taken from the browser.
    expect(fireEvent.mouseDown(target, ctrl)).toBe(false)
    expect(fireEvent.click(target, ctrl)).toBe(false)
    await advance(50)
    expect(stored()).toEqual([["src/server/handler.go", null]])
    // Nothing was added to the text's own elements.
    expect(paragraph.outerHTML).toBe(html)
    expect(paragraph.querySelectorAll("*")).toHaveLength(2)
  })

  it("open a path in code the Markdown renderer doesn't mark (raw code here) at its line", async () => {
    await renderPage()
    const target = pointAt("src/server/handler_test.go:12")
    fireEvent.click(target, ctrl)
    await advance(50)
    expect(stored()).toEqual([["src/server/handler_test.go", 12]])
  })

  it("leave a link's own Ctrl+click to it, and text outside the marked parts alone", async () => {
    await renderPage()
    expect(fireEvent.click(pointAt("docs/design.md"), ctrl)).toBe(true)
    expect(fireEvent.click(pointAt("src/main.ts", screen.getByTestId("outside")), ctrl)).toBe(true)
    await advance(50)
    expect(stored()).toEqual([])
  })

  it("open from a Bash card's output and a Grep card's, a Grep line at its line", async () => {
    await renderPage()
    fireEvent.click(pointAt("src/lib/thumbnail.py"), ctrl)
    await advance(50)
    const grep = document.querySelector("[data-tool-call='g1']")!
    fireEvent.click(pointAt("handler.go", grep), ctrl)
    await advance(50)
    expect(stored()).toEqual([
      ["src/lib/thumbnail.py", null],
      ["src/server/handler.go", 14],
    ])
  })

  it("leave a text selection's drag as it is: a press without the key isn't taken", async () => {
    await renderPage()
    const target = pointAt("src/server/handler.go,")
    expect(fireEvent.mouseDown(target, { clientX: 0, clientY: 0, button: 0 })).toBe(true)
    expect(fireEvent.mouseUp(target, { clientX: 0, clientY: 0, button: 0 })).toBe(true)
  })

  it("open from a Codex command card's command and output, as from a Bash card's", async () => {
    await renderPage()
    // The card's marked part, found by its output.
    const card = textAt("see src/lib/hooks.ts").node.parentElement!.closest("[data-text-paths]")!
    fireEvent.click(pointAt("hooks.ts", card), ctrl)
    await advance(50)
    fireEvent.click(pointAt("design.md", card), ctrl)
    await advance(50)
    expect(stored()).toEqual([
      ["src/lib/hooks.ts", 7],
      ["docs/design.md", null],
    ])
  })

  it("open a bare file name in a message's text, but not in a tool's output, where it is relative to what was listed", async () => {
    await renderPage()
    const listed = document.querySelector("[data-tool-call='b2']")!
    expect(fireEvent.click(pointAt("hooks.ts", listed), ctrl)).toBe(true)
    await advance(50)
    expect(stored()).toEqual([])
    // An abbreviation isn't a file.
    expect(fireEvent.click(pointAt("e.g", screen.getByTestId("bare")), ctrl)).toBe(true)
    fireEvent.click(pointAt("README.md", screen.getByTestId("bare")), ctrl)
    await advance(50)
    expect(stored()).toEqual([["README.md", null]])
  })

  it("open a diff's files without its a/ and b/", async () => {
    await renderPage()
    const diff = document.querySelector("[data-tool-call='b3']")!
    const plus = textAt("+++ b/web", 6, diff)
    Object.defineProperty(document, "caretPositionFromPoint", { configurable: true, value: () => ({ offsetNode: plus.node, offset: plus.offset }) })
    fireEvent.click(plus.node.parentElement!, ctrl)
    await advance(50)
    expect(stored()).toEqual([["web/src/x.ts", null]])
  })
})
