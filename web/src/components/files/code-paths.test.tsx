// @vitest-environment happy-dom
// A file's path written as inline code in a message, on a main session's
// page: a link to the file's tab that a plain click or Enter opens. Other
// code, prose and a tool's output keep the ⌘/Ctrl+click of
// `lib/text-path-links.ts`. happy-dom lays nothing out: the point's text
// node and offset (`caretPositionFromPoint`) and the path's boxes are given
// by the test.
import { act, cleanup, fireEvent } from "@testing-library/react"
import { useContext, useEffect, useRef, useState } from "react"
import { MemoryRouter } from "react-router"
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"

import { seedState } from "@/api/mock/state"
import { Message, MessageContent, MessageResponse } from "@/components/ai-elements/message"
import { TabPanelLayout } from "@/components/library/tab-panel"
import { TextPathLinks } from "@/components/session/text-path-links"
import { ToolCall } from "@/components/session/tool-call"
import { TAB_PANEL_STORAGE_KEY } from "@/lib/tab-panel"
import { stubHighlights } from "@/test/find"
import { advance, renderWithBackend } from "@/test/render"

import { ScopeOpener } from "./code-path-info"
import { CodePathsProvider } from "./code-paths"
import { SessionFilesInfoProvider } from "./files-context"

const SESSION = "web-vite"
const cwd = seedState().sessions.find((s) => s.sessionId === SESSION)!.cwd

const MARKDOWN = [
  "Tests in `src/a.ts:14`, see `main.go`, `.env`, `config/.env` and `/etc/hosts`.",
  "",
  "Push `origin/main`, send `application/json` to `/api/sessions` of `owner/repo`; see `src/lib`.",
  "",
  "Call `console.log`, `fmt.Println`, `process.env`, `os.path`, `http.Handler`, `JSON.parse`, `Promise.all`, `Object.keys`, `Node.js` and `github.com`.",
  "",
  "Run `cd web && npm test`, then `cat src/lib/hooks.ts`; the handler is in src/server/handler.go.",
  "",
  "A link: [`src/c.ts`](https://example.com/c), `src/` and `\"src/q.ts\"`.",
  "",
  "```sh",
  "cat src/d.ts",
  "```",
].join("\n")

/** Counts how often a part of a message renders with the opener. */
let probeRenders = 0
function Probe() {
  useContext(ScopeOpener)
  probeRenders++
  return null
}

/** Sets the message's text after the first render (a streaming message's). */
let setText: (text: string) => void = () => {}

function Conversation({ markdown }: { markdown: string }) {
  const ref = useRef<HTMLDivElement>(null)
  const [text, set] = useState(markdown)
  useEffect(() => {
    setText = set
  }, [])
  return (
    <>
      <TextPathLinks target={ref} />
      <CodePathsProvider>
        <div ref={ref}>
          <Message from="assistant">
            <MessageContent>
              <MessageResponse>{text}</MessageResponse>
              <Probe />
            </MessageContent>
          </Message>
          <ToolCall
            agent="claude_code"
            event={{ kind: "tool_call", id: "b1", at: "2026-12-29T10:00:00Z", tool: "Bash", input: { command: "ls src/lib" }, status: "completed", output: "src/lib/thumbnail.py" }}
          />
          {/* Markdown outside a message's content (a tool card's): not marked. */}
          <div data-testid="outside">
            <MessageResponse>{"See `src/outside.ts`."}</MessageResponse>
          </div>
        </div>
      </CodePathsProvider>
    </>
  )
}

async function renderPage({ agent = false, markdown = MARKDOWN } = {}) {
  const conversation = (
    <TabPanelLayout sessionId={SESSION} agent={agent}>
      <Conversation markdown={markdown} />
    </TabPanelLayout>
  )
  await renderWithBackend(
    <MemoryRouter>
      {agent ? (
        conversation
      ) : (
        <SessionFilesInfoProvider info={{ sessionId: SESSION, title: "Vite", device: "mac", cwd, blocker: null, turnsEnded: 0 }}>
          {conversation}
        </SessionFilesInfoProvider>
      )}
    </MemoryRouter>,
    { state: seedState() },
  )
  await advance(50)
}

const marked = () => [...document.querySelectorAll<HTMLElement>("code[data-code-path]")]
const codeOf = (text: string) => [...document.querySelectorAll<HTMLElement>("code")].find((code) => code.textContent === text)!

const stored = () =>
  (JSON.parse(localStorage.getItem(TAB_PANEL_STORAGE_KEY) ?? "{}")[SESSION]?.tabs ?? [])
    .filter((tab: { kind: string }) => tab.kind === "file")
    .map((tab: { path: string; goTo?: { line: number } }) => [tab.path, tab.goTo?.line ?? null])

/** The point (0, 0) stands at `needle`'s third character, inside its boxes. */
function pointAt(needle: string, within: Element = document.body) {
  const walker = document.createTreeWalker(within, NodeFilter.SHOW_TEXT)
  for (let node = walker.nextNode() as Text | null; node; node = walker.nextNode() as Text | null) {
    const i = node.data.indexOf(needle)
    if (i < 0) continue
    Object.defineProperty(document, "caretPositionFromPoint", { configurable: true, value: () => ({ offsetNode: node, offset: i + 2 }) })
    return node.parentElement!
  }
  throw new Error(`no text ${needle}`)
}

const at = { clientX: 0, clientY: 0, button: 0 }
const ctrl = { ...at, ctrlKey: true }

let highlights: ReturnType<typeof stubHighlights>
beforeEach(() => {
  vi.useFakeTimers()
  window.innerWidth = 1280
  probeRenders = 0
  highlights = stubHighlights()
  vi.spyOn(Range.prototype, "getClientRects").mockImplementation(() => [new DOMRect(-5, -5, 10, 10)] as unknown as DOMRectList)
})
afterEach(() => {
  cleanup()
  highlights.restore()
  vi.restoreAllMocks()
  vi.useRealTimers()
  Reflect.deleteProperty(document, "caretPositionFromPoint")
  document.getSelection()?.removeAllRanges()
  localStorage.removeItem(TAB_PANEL_STORAGE_KEY)
})

describe("a path written as inline code in a message", () => {
  it("marks the inline code that is one path as a whole, and no other code", async () => {
    await renderPage()
    expect(marked().map((code) => [code.textContent, code.dataset.codePath, code.dataset.codePathLine ?? null])).toEqual([
      ["src/a.ts:14", "src/a.ts", "14"],
      [".env", ".env", null],
      ["config/.env", "config/.env", null],
    ])
    // A bare file name, dotted API names, a `/` without a file's name after it, a command, a path in a link, a directory, quotes, a fence and code outside a message's content aren't.
    const names = ["console.log", "fmt.Println", "process.env", "os.path", "http.Handler", "JSON.parse", "Promise.all", "Object.keys", "Node.js", "github.com"]
    const slashes = ["/etc/hosts", "origin/main", "application/json", "/api/sessions", "owner/repo", "src/lib"]
    for (const text of ["main.go", ...names, ...slashes, "cd web && npm test", "cat src/lib/hooks.ts", "src/c.ts", "src/", '"src/q.ts"', "src/outside.ts"]) {
      expect(codeOf(text).hasAttribute("data-code-path")).toBe(false)
    }
    expect(document.querySelector("pre code, [data-code-fence] code")?.hasAttribute("data-code-path") ?? false).toBe(false)
  })

  it("is a link for the keyboard and screen readers, without a native tooltip, its classes those of any inline code and more", async () => {
    await renderPage()
    const code = codeOf("src/a.ts:14")
    expect(code.getAttribute("role")).toBe("link")
    expect(code.tabIndex).toBe(0)
    expect(code.getAttribute("aria-label")).toBe("Open src/a.ts at line 14 in a tab")
    expect(codeOf(".env").getAttribute("aria-label")).toBe("Open .env in a tab")
    expect(code.hasAttribute("title")).toBe(false)
    const plain = codeOf("cd web && npm test")
    expect(plain.hasAttribute("role")).toBe(false)
    expect(plain.hasAttribute("tabindex")).toBe(false)
    for (const name of plain.classList) expect(code.classList.contains(name)).toBe(true)
  })

  it("marks none on an agent's page", async () => {
    await renderPage({ agent: true })
    expect(marked()).toEqual([])
    expect(document.querySelectorAll("code[role=link]")).toHaveLength(0)
  })

  it("opens the file's tab at its line on a plain click", async () => {
    await renderPage()
    fireEvent.mouseDown(codeOf("src/a.ts:14"), at)
    fireEvent.mouseUp(codeOf("src/a.ts:14"), at)
    fireEvent.click(codeOf("src/a.ts:14"), at)
    await advance(50)
    fireEvent.click(codeOf(".env"), at)
    await advance(50)
    expect(stored()).toEqual([
      ["src/a.ts", 14],
      [".env", null],
    ])
  })

  it("opens nothing on a press that selects text: a selection it made or changed, or a drag", async () => {
    await renderPage()
    const code = codeOf("src/a.ts:14")
    // Made by the press (no selection at the press, one at the click).
    fireEvent.mouseDown(code, at)
    act(() => document.getSelection()!.selectAllChildren(code))
    fireEvent.click(code, at)
    await advance(50)
    // Changed by it (Shift+click).
    act(() => document.getSelection()!.setBaseAndExtent(code.firstChild!, 0, code.firstChild!, 3))
    fireEvent.mouseDown(code, { ...at, shiftKey: true })
    act(() => document.getSelection()!.setBaseAndExtent(code.firstChild!, 0, code.firstChild!, 8))
    fireEvent.click(code, { ...at, shiftKey: true })
    await advance(50)
    act(() => document.getSelection()!.removeAllRanges())
    fireEvent.mouseDown(code, at)
    fireEvent.click(code, { ...at, clientX: 30 })
    await advance(50)
    // A double click's second click neither.
    fireEvent.click(code, { ...at, detail: 2 })
    await advance(50)
    expect(stored()).toEqual([])
  })

  it("opens on a click inside a selection it found there, which the browser collapses only after the click", async () => {
    await renderPage()
    const code = codeOf("src/a.ts:14")
    act(() => document.getSelection()!.selectAllChildren(code))
    fireEvent.mouseDown(code, at)
    fireEvent.mouseUp(code, at)
    fireEvent.click(code, at)
    await advance(50)
    expect(stored()).toEqual([["src/a.ts", 14]])
  })

  it("isn't focused by a press, so a drag from its start selects text, and is focusable again after it", async () => {
    await renderPage()
    const code = codeOf("src/a.ts:14")
    fireEvent.mouseDown(code, at)
    expect(code.hasAttribute("tabindex")).toBe(false)
    await advance(1)
    expect(code.tabIndex).toBe(0)
  })

  it("opens on Enter, not on Space", async () => {
    await renderPage()
    const code = codeOf(".env")
    code.focus()
    expect(fireEvent.keyDown(code, { key: " " })).toBe(true)
    await advance(50)
    expect(stored()).toEqual([])
    expect(fireEvent.keyDown(code, { key: "Enter" })).toBe(false)
    await advance(50)
    expect(stored()).toEqual([[".env", null]])
  })

  it("opens once on Ctrl+click too, without the hint by the pointer or the underline while Ctrl is held", async () => {
    await renderPage()
    const code = pointAt("src/a.ts:14")
    fireEvent.pointerMove(code, ctrl)
    expect(document.querySelector("[data-text-path-hint]")).toBeNull()
    expect(highlights.marked("text-path" as "find-match")).toEqual([])
    expect(code.closest<HTMLElement>("[data-text-paths]")!.style.cursor).toBe("")
    fireEvent.mouseDown(code, ctrl)
    fireEvent.click(code, ctrl)
    await advance(50)
    expect(stored()).toEqual([["src/a.ts", 14]])
  })

  it("leaves prose, a command in code and a tool's output to Ctrl+click, as before", async () => {
    await renderPage()
    // A plain click on them is the browser's.
    expect(fireEvent.click(pointAt("src/server/handler.go"), at)).toBe(true)
    expect(fireEvent.click(pointAt("cat src/lib/hooks.ts"), at)).toBe(true)
    await advance(50)
    expect(stored()).toEqual([])
    // Ctrl held: the hint, and a Ctrl+click opens.
    const prose = pointAt("src/server/handler.go")
    fireEvent.pointerMove(prose, ctrl)
    expect(document.querySelector("[data-text-path-hint]")!.textContent).toBe("Ctrl+click to open the file")
    expect(fireEvent.click(prose, ctrl)).toBe(false)
    await advance(50)
    const command = codeOf("cat src/lib/hooks.ts")
    Object.defineProperty(document, "caretPositionFromPoint", { configurable: true, value: () => ({ offsetNode: command.firstChild, offset: 6 }) })
    fireEvent.pointerMove(command, ctrl)
    expect(highlights.marked("text-path" as "find-match")).toEqual(["src/lib/hooks.ts"])
    expect(fireEvent.click(command, ctrl)).toBe(false)
    await advance(50)
    const output = document.querySelector("[data-tool-call='b1']")!
    expect(fireEvent.click(pointAt("thumbnail.py", output), ctrl)).toBe(false)
    await advance(50)
    // A bare file name as inline code: the hint with Ctrl held, and Ctrl+click.
    const bare = codeOf("main.go")
    expect(fireEvent.click(bare, at)).toBe(true)
    Object.defineProperty(document, "caretPositionFromPoint", { configurable: true, value: () => ({ offsetNode: bare.firstChild, offset: 2 }) })
    fireEvent.pointerMove(bare, ctrl)
    expect(highlights.marked("text-path" as "find-match")).toEqual(["main.go"])
    expect(document.querySelector("[data-text-path-hint]")!.textContent).toBe("Ctrl+click to open the file")
    expect(fireEvent.click(bare, ctrl)).toBe(false)
    await advance(50)
    expect(stored()).toEqual([
      ["src/server/handler.go", null],
      ["src/lib/hooks.ts", null],
      ["src/lib/thumbnail.py", null],
      ["main.go", null],
    ])
  })

  it("doesn't render a message again when the panel changes", async () => {
    await renderPage()
    const before = probeRenders
    fireEvent.click(codeOf(".env"), at)
    await advance(50)
    expect(stored()).toEqual([[".env", null]])
    expect(probeRenders).toBe(before)
  })

  it("keeps the same element while its text becomes a path and stops being one, as a message streams", async () => {
    await renderPage({ markdown: "See `src/a.t` here." })
    const code = document.querySelector<HTMLElement>("[data-text-paths] p code")!
    expect(code.dataset.codePath).toBe("src/a.t")
    act(() => setText("See `src/a.t.` here."))
    await advance(50)
    expect(document.querySelector("[data-text-paths] p code")).toBe(code)
    expect(code.textContent).toBe("src/a.t.")
    expect(code.hasAttribute("data-code-path")).toBe(false)
    expect(code.hasAttribute("role")).toBe(false)
    expect(code.hasAttribute("tabindex")).toBe(false)
    act(() => setText("See `src/a.ts` here."))
    await advance(50)
    expect(document.querySelector("[data-text-paths] p code")).toBe(code)
    expect(code.dataset.codePath).toBe("src/a.ts")
    expect(code.getAttribute("role")).toBe("link")
  })
})
