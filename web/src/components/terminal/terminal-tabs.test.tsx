// @vitest-environment happy-dom
// Terminals as the session page's tabs, against the mock's terminals: the
// new tab's card and why it is disabled, starting a terminal and the tab
// becoming it, a start that failed, and closing one with a program running.
// xterm itself needs a real browser; a fake instance stands in for it.
import { act, cleanup, fireEvent, screen, within } from "@testing-library/react"
import { MemoryRouter } from "react-router"
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"

import { seedState } from "@/api/mock/state"
import { busyTerminal, fullTerminals, oneTerminal, severalTerminals } from "@/api/mock/terminals-demo"
import type { MockTerminalSeed, MockTerminalStart } from "@/api/mock/terminals"
import type { TerminalInfo } from "@/api/terminals"
import type { CircusClient } from "@/api/types"
import type { TerminalViewHooks } from "@/state/terminals"
import { TabPanelLayout, TabPanelToggle } from "@/components/library/tab-panel"
import { advance, renderWithBackend } from "@/test/render"

import type { TerminalSessionInfo } from "./terminal-context"
import { TerminalSession } from "./terminal-session"

/** The fake instances' hooks by terminal, and whether the next one fails to load. */
const xterm = vi.hoisted(() => ({ hooks: new Map<string, TerminalViewHooks>(), fail: 0, written: new Map<string, number>() }))

vi.mock("@/lib/terminal-xterm", () => ({
  createXtermView: (terminal: TerminalInfo, hooks: TerminalViewHooks) => {
    if (xterm.fail > 0) {
      xterm.fail--
      throw new Error("Failed to fetch dynamically imported module")
    }
    xterm.hooks.set(terminal.terminalId, hooks)
    let focused = false
    return {
      write: (data: Uint8Array, done: () => void) => {
        xterm.written.set(terminal.terminalId, (xterm.written.get(terminal.terminalId) ?? 0) + data.length)
        done()
      },
      reset: () => {},
      attach: () => {},
      detach: () => {},
      fit: () => null,
      focus: () => {
        focused = true
        hooks.onFocusChange(true)
      },
      hasFocus: () => focused,
      setStyle: () => {},
      setInputEnabled: () => {},
      find: () => false,
      clearSearch: () => {},
      dispose: () => {
        focused = false
      },
    }
  },
}))

async function renderSession({
  blocker = null,
  seeds = [],
  start = "ok",
  sessionId = "web-vite",
  state = seedState(),
  wrapClient,
}: {
  blocker?: TerminalSessionInfo["blocker"]
  seeds?: MockTerminalSeed[]
  start?: MockTerminalStart
  sessionId?: string
  state?: ReturnType<typeof seedState>
  wrapClient?: (client: CircusClient) => CircusClient
} = {}) {
  await renderWithBackend(
    <MemoryRouter>
      <TerminalSession sessionId={sessionId} enabled blocker={blocker}>
        <TabPanelLayout sessionId={sessionId}>
          <TabPanelToggle />
        </TabPanelLayout>
      </TerminalSession>
    </MemoryRouter>,
    { state, options: { terminalSeeds: seeds, terminalStart: start }, wrapClient },
  )
  await advance(500)
}

const panel = () => document.querySelector<HTMLElement>("[data-tab-panel]")!
const tabTitles = () => within(panel()).getAllByRole("tab").map((tab) => tab.textContent)
const card = () => within(panel()).getByRole("button", { name: "Terminal" })
const blockedLine = () => panel().querySelector<HTMLElement>("#terminal-blocked-line")!
const keepNothing = () => localStorage.removeItem("circus.tabPanel")

async function showNewTab() {
  fireEvent.click(screen.getByRole("button", { name: "Show tabs" }))
  await advance(300)
}

beforeEach(() => {
  vi.useFakeTimers()
  window.innerWidth = 1280
  xterm.hooks.clear()
  xterm.written.clear()
  xterm.fail = 0
})
afterEach(() => {
  cleanup()
  vi.useRealTimers()
})

describe("the new tab's Terminal card", () => {
  it("is enabled where a terminal can be opened, the line under the cards empty but there", async () => {
    await renderSession()
    await showNewTab()
    expect((card() as HTMLButtonElement).disabled).toBe(false)
    expect(blockedLine().textContent).toBe("")
    // Its room is kept, so the cards don't move when it says something.
    expect(blockedLine().className).toContain("min-h-10")
  })

  it.each([
    ["archived", "This session is archived, so it can't open a terminal."],
    ["folder", "The session's folder isn't ready yet."],
    ["offline", "The session's device is offline."],
  ] as const)("is disabled for a session that is %s, and says why", async (blocker, text) => {
    await renderSession({ blocker })
    await showNewTab()
    expect((card() as HTMLButtonElement).disabled).toBe(true)
    expect(blockedLine().textContent).toBe(text)
    expect(card().getAttribute("aria-describedby")).toBe("terminal-blocked-line")
  })

  it("is disabled once the session has 8 terminals", async () => {
    await renderSession({ seeds: fullTerminals() })
    await showNewTab()
    expect(tabTitles()).toHaveLength(8)
    fireEvent.click(within(panel()).getByRole("button", { name: "New tab" }))
    await advance(100)
    expect((card() as HTMLButtonElement).disabled).toBe(true)
    expect(blockedLine().textContent).toBe("This session already has 8 terminals, the most it can have.")
  })
})

describe("starting a terminal", () => {
  it("shows Starting in the tab, which then becomes the terminal in its place", async () => {
    await renderSession()
    await showNewTab()
    fireEvent.click(card())
    await advance(50)
    expect(tabTitles()).toEqual(["Terminal"])
    expect(within(panel()).getByRole("status").textContent).toBe("Starting")
    await advance(1000)
    expect(tabTitles()).toEqual(["zsh"])
    expect(panel().querySelector("[data-terminal-host]")).not.toBeNull()
    expect(within(panel()).getByRole("tab", { name: "zsh" }).getAttribute("aria-selected")).toBe("true")
  })

  it("keeps showing Starting while the device hasn't answered", async () => {
    await renderSession({ start: "hang" })
    await showNewTab()
    fireEvent.click(card())
    await advance(5000)
    expect(within(panel()).getByRole("status").textContent).toBe("Starting")
  })

  it("shows the device's words when the shell didn't start, and tries again", async () => {
    await renderSession({ start: "fail" })
    await showNewTab()
    fireEvent.click(card())
    await advance(1000)
    const alert = within(panel()).getByRole("alert")
    expect(alert.textContent).toContain("The terminal didn't start")
    expect(alert.textContent).toContain("fork/exec /bin/zsh: no such file or directory")
    fireEvent.click(within(alert).getByRole("button", { name: "Try again" }))
    await advance(50)
    expect(within(panel()).getByRole("status").textContent).toBe("Starting")
  })
})

describe("closing a terminal", () => {
  it("closes an idle one at once", async () => {
    await renderSession({ seeds: severalTerminals() })
    await showNewTab()
    expect(tabTitles()).toHaveLength(3)
    fireEvent.click(within(panel()).getByRole("button", { name: "Close zsh" }))
    await advance(500)
    expect(tabTitles()).toHaveLength(2)
    expect(screen.queryByRole("dialog")).toBeNull()
  })

  it("asks first while a program runs: Cancel keeps it, Close ends it", async () => {
    await renderSession({ seeds: busyTerminal() })
    await showNewTab()
    expect(tabTitles()).toEqual(["zsh"])
    fireEvent.click(within(panel()).getByRole("button", { name: "Close zsh" }))
    await advance(500)
    const dialog = screen.getByRole("dialog", { name: "Close zsh?" })
    expect(dialog.textContent).toContain("A program is still running in this terminal. Close it anyway?")
    fireEvent.click(within(dialog).getByRole("button", { name: "Cancel" }))
    await advance(500)
    expect(screen.queryByRole("dialog")).toBeNull()
    expect(tabTitles()).toEqual(["zsh"])

    fireEvent.click(within(panel()).getByRole("button", { name: "Close zsh" }))
    await advance(500)
    fireEvent.click(within(screen.getByRole("dialog")).getByRole("button", { name: "Close" }))
    await advance(500)
    // The last tab closed: the panel hides.
    expect(document.querySelector("[data-tab-panel]")).toBeNull()
  })
})

describe("a terminal's tab", () => {
  it("is one width, whatever its title, as its placeholder and its starting tab are", async () => {
    await renderSession({ seeds: severalTerminals() })
    await showNewTab()
    const tabs = [...panel().querySelectorAll<HTMLElement>("[data-tab]")]
    expect(tabs.map((tab) => tab.className.split(" ").filter((c) => /^(max-)?w-/.test(c)))).toEqual([["w-40"], ["w-40"], ["w-40"]])
    fireEvent.click(within(panel()).getByRole("button", { name: "New tab" }))
    await advance(100)
    // A new tab sizes to its title; once its Terminal card is chosen it is a terminal's.
    expect(panel().querySelector<HTMLElement>("[data-kind=new]")!.className).toContain("max-w-40")
    fireEvent.click(card())
    await advance(50)
    expect(panel().querySelector<HTMLElement>("[data-kind=new]")!.className.split(" ")).toContain("w-40")
  })

  it("says when the device is offline, and stops saying it when the device is back", async () => {
    const state = seedState()
    await renderSession({ seeds: oneTerminal(), sessionId: "dotfiles-go", state })
    await showNewTab()
    const line = () => panel().querySelector("[data-terminal-unreachable]")
    expect(line()?.textContent).toBe("The device is offline. The terminal continues when it reconnects.")
    state.devices.find((d) => d.name === "eric-win")!.online = true
    await advance(1_000)
    expect(line()).toBeNull()
  })

  it("moves focus to its tab on Ctrl+Shift+`", async () => {
    await renderSession({ seeds: severalTerminals() })
    await showNewTab()
    const selected = within(panel()).getAllByRole("tab").find((tab) => tab.getAttribute("aria-selected") === "true")!
    const host = panel().querySelector<HTMLElement>("[role=tabpanel]:not([hidden]) [data-terminal-host]")!
    act(() => host.focus())
    expect(document.activeElement).toBe(host)
    act(() => xterm.hooks.get(host.dataset.terminalHost!)!.onKey("leave"))
    expect(document.activeElement).toBe(selected)
  })

  it("gives focus to the tab selected next when the terminal that had it ends", async () => {
    await renderSession({ seeds: severalTerminals() })
    await showNewTab()
    const host = panel().querySelector<HTMLElement>("[role=tabpanel]:not([hidden]) [data-terminal-host]")!
    act(() => host.focus())
    await advance(50)
    const id = host.dataset.terminalHost!
    act(() => xterm.hooks.get(id)!.onData("exit\r"))
    await advance(1_000)
    const tabs = within(panel()).getAllByRole("tab")
    expect(tabs).toHaveLength(2)
    expect(document.activeElement).toBe(tabs.find((tab) => tab.getAttribute("aria-selected") === "true"))
  })

  it("says so, with a retry, when its code didn't load", async () => {
    xterm.fail = 1
    await renderSession({ seeds: severalTerminals() })
    await showNewTab()
    const alert = within(panel()).getByRole("alert")
    expect(alert.textContent).toContain("The terminal couldn't be shown. Its code didn't load.")
    fireEvent.click(within(alert).getByRole("button", { name: "Try again" }))
    await advance(100)
    expect(within(panel()).queryByRole("alert")).toBeNull()
  })

  it("receives nothing for terminals that aren't selected", async () => {
    await renderSession({ seeds: severalTerminals() })
    await showNewTab()
    // Only the selected one has an instance and is written to.
    expect(xterm.hooks.size).toBe(1)
    const subscriptions = (window as unknown as Record<string, { subscriptions(): string[][] }>)["__circus_mock_terminals__"]!
    expect(subscriptions.subscriptions()).toEqual([[[...xterm.hooks.keys()][0]]])
    fireEvent.click(within(panel()).getByRole("button", { name: "Hide tabs" }))
    await advance(100)
    expect(subscriptions.subscriptions()).toEqual([[]])
  })
})

describe("a terminal channel that never connects", () => {
  it("leaves the panel as with no terminals: the card is disabled, saying why", async () => {
    keepNothing()
    await renderSession({
      wrapClient: (client) => ({
        ...client,
        terminals: {
          ...client.terminals,
          openChannel: (handlers) => {
            setTimeout(() => handlers.onClose(), 10)
            return { send: () => {}, close: () => {} }
          },
        },
      }),
    })
    await showNewTab()
    expect(tabTitles()).toEqual(["New tab"])
    expect((card() as HTMLButtonElement).disabled).toBe(true)
    expect(blockedLine().textContent).toBe("Can't reach the terminal service.")
  })
})

