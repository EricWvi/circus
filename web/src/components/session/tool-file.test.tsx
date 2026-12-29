// @vitest-environment happy-dom
// A tool card's file opens in the tab panel from its name: Claude's Read,
// Edit, Write and NotebookEdit cards (their title, and a group's row of one
// call), and each path of a Codex file change. Pressing the name opens the
// file's tab or selects it and shows the panel, and never toggles the
// card; the card's own toggle keeps working by pointer and keyboard; both
// are reached by the keyboard and named. A file inside the working
// directory is the tree's tab, one outside keeps its absolute path. An
// agent's page has no file tabs: its cards are as they were.
import { cleanup, fireEvent, screen, within } from "@testing-library/react"
import { useState, type ReactNode } from "react"
import { MemoryRouter } from "react-router"
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"

import { seedState } from "@/api/mock/state"
import { SessionFilesInfoProvider } from "@/components/files/files-context"
import type { FilesBlocker } from "@/components/files/files-info"
import { TabPanelLayout, TabPanelToggle } from "@/components/library/tab-panel"
import { emptyToolCards, groupOpen, itemOpen, setGroupOpen, setItemOpen } from "@/lib/session-events/tool-cards"
import type { ToolGroupItem } from "@/lib/session-events/tool-groups"
import { TAB_PANEL_STORAGE_KEY } from "@/lib/tab-panel"
import type { CodexItem, CodexItemEvent, ToolCallEvent } from "@/lib/types"
import { advance, renderWithBackend } from "@/test/render"

import { CodexItemCard } from "./codex-item"
import { ToolCall } from "./tool-call"
import { ToolGroup } from "./tool-group"

const SESSION = "web-vite"
const at = "2026-12-29T10:00:00Z"

/** The session's working directory, as the mock's seed has it. */
const cwd = seedState().sessions.find((s) => s.sessionId === SESSION)!.cwd

const call = (id: string, tool: string, input: Record<string, unknown>): ToolCallEvent & ToolGroupItem => ({
  kind: "tool_call",
  id,
  at,
  tool,
  input,
  status: "completed",
  output: "",
})

const change = (path: string, movePath = "") => ({ path, kind: "update" as const, movePath, diff: "@@ -1 +1 @@\n-a\n+b\n" })
const codex = (changes: ReturnType<typeof change>[]): CodexItemEvent => ({
  kind: "codex_item",
  id: "codex:c1",
  at,
  item: { type: "fileChange", changes } as CodexItem,
  status: "completed",
})

/** A card that opens and closes as the session view keeps it, closed at first. */
function Card({ event }: { event: ToolCallEvent }) {
  const [open, setOpen] = useState(false)
  return <ToolCall agent="claude_code" event={event} open={open} onOpenChange={setOpen} />
}

function Group({ items }: { items: ToolGroupItem[] }) {
  const [cards, setCards] = useState(emptyToolCards)
  const id = `tools:${items[0]!.id}`
  return (
    <ToolGroup
      id={id}
      agent="claude_code"
      items={items}
      toolCalls={items.length}
      open={groupOpen(cards, { id, items })}
      onOpenChange={(open) => setCards((s) => setGroupOpen(s, id, open))}
      itemOpen={(item) => itemOpen(cards, item, false)}
      onItemOpenChange={(item, open) => setCards((s) => setItemOpen(s, item.id, open, false))}
    />
  )
}

/** On a main session's page (with its files), or an agent's (without). */
async function renderOnPage(ui: ReactNode, { agent = false, blocker = null }: { agent?: boolean; blocker?: FilesBlocker | null } = {}) {
  const state = seedState()
  const panel = (
    <TabPanelLayout sessionId={SESSION} agent={agent}>
      <div data-testid="conversation">
        <TabPanelToggle />
        {ui}
      </div>
    </TabPanelLayout>
  )
  await renderWithBackend(
    <MemoryRouter>
      {agent ? panel : <SessionFilesInfoProvider info={{ sessionId: SESSION, cwd, blocker, turnsEnded: 0 }}>{panel}</SessionFilesInfoProvider>}
    </MemoryRouter>,
    { state },
  )
  await advance(50)
}

const panel = () => document.querySelector<HTMLElement>("[data-tab-panel]")
const tabTitles = () => (panel() ? within(panel()!).queryAllByRole("tab").map((tab) => tab.textContent) : [])
const selected = () => within(panel()!).getAllByRole("tab").find((tab) => tab.getAttribute("aria-selected") === "true")?.textContent
const storedFiles = () =>
  (JSON.parse(localStorage.getItem(TAB_PANEL_STORAGE_KEY) ?? "{}")[SESSION]?.tabs ?? [])
    .filter((tab: { kind: string }) => tab.kind === "file")
    .map((tab: { path: string }) => tab.path)
const cardOf = (element: Element) => element.closest<HTMLElement>("[data-tool-call]")!
const fileName = (name: string) => screen.getByRole("button", { name: `Open ${name} in a tab` })

beforeEach(() => {
  vi.useFakeTimers()
  window.innerWidth = 1280
})
afterEach(() => {
  cleanup()
  vi.useRealTimers()
  localStorage.removeItem(TAB_PANEL_STORAGE_KEY)
})

describe("a Claude card's file", () => {
  it("opens in a tab from the path in the title, without toggling the card; pressed again, it selects that tab", async () => {
    await renderOnPage(
      <>
        <Card event={call("a", "Read", { file_path: `${cwd}/src/server/handler.go` })} />
      </>,
    )
    // The path, as the title showed it, is what is pressed.
    const path = `${cwd}/src/server/handler.go`
    const name = fileName(path)
    expect(name.textContent).toBe(path)
    const card = cardOf(name)
    expect(card.getAttribute("data-state")).toBe("closed")
    fireEvent.click(name)
    await advance(50)
    expect(card.getAttribute("data-state")).toBe("closed")
    expect(tabTitles()).toEqual(["handler.go"])
    // The tree's relative path: the tree and the card open one tab.
    expect(storedFiles()).toEqual(["src/server/handler.go"])

    fireEvent.click(within(panel()!).getByRole("button", { name: "New tab" }))
    await advance(50)
    expect(selected()).toBe("New tab")
    fireEvent.click(fileName(path))
    await advance(50)
    expect(tabTitles()).toEqual(["handler.go", "New tab"])
    expect(selected()).toBe("handler.go")
  })

  it("shows the panel when it is hidden", async () => {
    await renderOnPage(<Card event={call("a", "Write", { file_path: "/etc/hosts" })} />)
    fireEvent.click(fileName("/etc/hosts"))
    await advance(50)
    fireEvent.click(within(panel()!).getByRole("button", { name: /Hide tabs/ }))
    await advance(50)
    expect(panel()).toBeNull()
    fireEvent.click(fileName("/etc/hosts"))
    await advance(50)
    expect(tabTitles()).toEqual(["hosts"])
  })

  it("keeps a file outside the working directory by its absolute path, and shows that directory", async () => {
    await renderOnPage(<Card event={call("a", "Edit", { file_path: "/etc//hosts", old_string: "a", new_string: "b" })} />)
    fireEvent.click(fileName("/etc//hosts"))
    await advance(100)
    expect(storedFiles()).toEqual(["/etc/hosts"])
    expect(panel()!.querySelector("[data-file-tab]")!.textContent).toContain("/etc")
  })

  it("leaves the card's toggle working by pointer and keyboard, the name next in the Tab order", async () => {
    await renderOnPage(<Card event={call("a", "NotebookEdit", { notebook_path: "/w/bench.ipynb" })} />)
    const name = fileName("/w/bench.ipynb")
    const card = cardOf(name)
    // The toggle is named by the title and the state, as before; nothing interactive is inside it.
    const toggle = screen.getByRole("button", { name: "NotebookEdit /w/bench.ipynb Completed" })
    expect(toggle.contains(name)).toBe(false)
    expect(toggle.querySelector("button, [role=button], a")).toBeNull()
    fireEvent.click(toggle)
    expect(card.getAttribute("data-state")).toBe("open")
    fireEvent.click(toggle)
    expect(card.getAttribute("data-state")).toBe("closed")
    // The toggle, then the name.
    const focusables = [...card.querySelectorAll<HTMLElement>("button, [tabindex='0']")]
    expect(focusables.indexOf(toggle)).toBeLessThan(focusables.indexOf(name))
    expect(name.tabIndex).toBe(0)
    // Enter and Space on the name open the file, and leave the card as it is.
    fireEvent.keyDown(name, { key: "Enter" })
    await advance(50)
    expect(tabTitles()).toEqual(["bench.ipynb"])
    expect(card.getAttribute("data-state")).toBe("closed")
    fireEvent.click(within(panel()!).getByRole("button", { name: "Close bench.ipynb" }))
    await advance(50)
    fireEvent.keyDown(name, { key: " " })
    fireEvent.keyUp(name, { key: " " })
    await advance(50)
    expect(tabTitles()).toEqual(["bench.ipynb"])
    expect(card.getAttribute("data-state")).toBe("closed")
  })

  it("is pressable in a group's row of one call, without opening the group", async () => {
    await renderOnPage(<Group items={[call("a", "Read", { file_path: "/home/dev/.gitconfig" })]} />)
    const name = fileName(".gitconfig")
    const group = name.closest<HTMLElement>("[data-tool-group]")!
    // The row still shows the verb and the name, the whole path on hover.
    const label = group.querySelector<HTMLElement>("[data-tool-group-label]")!
    expect(label.textContent).toBe("Read .gitconfig")
    expect(label.title).toBe("/home/dev/.gitconfig")
    fireEvent.click(name)
    await advance(50)
    expect(group.getAttribute("data-state")).toBe("closed")
    expect(tabTitles()).toEqual([".gitconfig"])
    fireEvent.click(screen.getByRole("button", { name: "Read .gitconfig" }))
    expect(group.getAttribute("data-state")).toBe("open")
  })

  it("keeps the group row's whole path on hover anywhere on it, and names its toggle by the row and its badges", async () => {
    const reviewed: CodexItemEvent = {
      ...codex([change("/etc/hosts")]),
      review: { reviewId: "r1", status: "approved", rationale: "", riskLevel: "low", action: "", actionType: "applyPatch" },
    }
    await renderOnPage(<Group items={[reviewed as ToolGroupItem]} />)
    const name = fileName("/etc/hosts")
    const row = name.closest<HTMLElement>("[data-tool-header]")!
    expect(row.title).toBe("Changed /etc/hosts")
    // The verb ignores the pointer, which finds the row's tooltip under it.
    expect(row.querySelector("[data-tool-group-label]")!.closest("[title]")).not.toBeNull()
    expect(screen.getByRole("button", { name: "Changed /etc/hosts Auto-review approved" })).toBeTruthy()
  })

  it("is not offered for a Windows path", async () => {
    await renderOnPage(<Card event={call("a", "Read", { file_path: "C:\\x\\y.ts" })} />)
    expect(document.querySelector("[data-tool-file]")).toBeNull()
  })

  it("is not offered for Grep, Glob or Bash", async () => {
    await renderOnPage(
      <>
        <Card event={call("g", "Grep", { pattern: "x", path: "/srv" })} />
        <Card event={call("h", "Glob", { pattern: "**/*.ts" })} />
        <Card event={call("b", "Bash", { command: "cat /etc/hosts" })} />
      </>,
    )
    expect(document.querySelector("[data-tool-file]")).toBeNull()
  })

  it("opens while the files can't be read, the tab saying why", async () => {
    await renderOnPage(<Card event={call("a", "Read", { file_path: "/etc/hosts" })} />, { blocker: "offline" })
    fireEvent.click(fileName("/etc/hosts"))
    await advance(100)
    expect(tabTitles()).toEqual(["hosts"])
    expect(panel()!.querySelector("[data-files-unavailable=offline]")).not.toBeNull()
  })
})

describe("a Codex file change's paths", () => {
  it("open each file, a relative path joined to the working directory, and the file a move went to", async () => {
    await renderOnPage(<CodexItemCard agent="codex" event={codex([change("src/main.go"), change("/etc/hosts"), change("old.md", "docs/new.md")])} />)
    fireEvent.click(fileName("src/main.go"))
    fireEvent.click(fileName("/etc/hosts"))
    fireEvent.click(fileName("docs/new.md"))
    await advance(50)
    expect(tabTitles()).toEqual(["main.go", "hosts", "new.md"])
    expect(storedFiles()).toEqual(["src/main.go", "/etc/hosts", "docs/new.md"])
  })

  it("opens a single change's file from its title, without toggling the card", async () => {
    await renderOnPage(<CodexItemCard agent="codex" event={codex([change(`${cwd}/README.md`)])} open={false} onOpenChange={() => {}} />)
    const inTitle = screen.getAllByRole("button", { name: /^Open .*README\.md in a tab$/ })[0]!
    const card = cardOf(inTitle)
    fireEvent.click(inTitle)
    await advance(50)
    expect(card.getAttribute("data-state")).toBe("closed")
    expect(tabTitles()).toEqual(["README.md"])
  })
})

describe("on an agent's page", () => {
  it("shows the cards as they were: no file to press, the toggle the card's own child", async () => {
    await renderOnPage(
      <>
        <Card event={call("a", "Read", { file_path: "/w/a.go" })} />
        <Group items={[call("b", "Write", { file_path: "/w/b.go" })]} />
        <CodexItemCard agent="codex" event={codex([change("c.go")])} />
      </>,
      { agent: true },
    )
    expect(document.querySelector("[data-tool-file], [data-tool-header]")).toBeNull()
    expect(screen.getByRole("button", { name: /^Read\s+\/w\/a\.go/ }).parentElement!.hasAttribute("data-tool-call")).toBe(true)
    expect(screen.getByText("c.go").tagName).toBe("SPAN")
  })
})
